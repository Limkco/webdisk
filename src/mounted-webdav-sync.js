import * as data from './data.js';
import { toSafeStorageKey } from './storage/keys.js';

const SYNC_QUERY_CONCURRENCY = 12;
const SYNC_UPDATE_ROWS = Math.floor((data.SQL_CHUNK_SIZE - 1) / 9);
const SYNC_INSERT_ROWS = Math.floor(data.SQL_CHUNK_SIZE / 10);

async function readChunkedRows(values, loadChunk) {
    const chunks = [];
    for (let i = 0; i < values.length; i += data.SQL_CHUNK_SIZE) {
        chunks.push(values.slice(i, i + data.SQL_CHUNK_SIZE));
    }

    const rows = [];
    for (let i = 0; i < chunks.length; i += SYNC_QUERY_CONCURRENCY) {
        const resultSets = await Promise.all(chunks
            .slice(i, i + SYNC_QUERY_CONCURRENCY)
            .map(chunk => loadChunk(chunk)));
        for (const resultSet of resultSets) rows.push(...resultSet);
    }
    return rows;
}

async function flushFileSync(db, userId, updatedFiles, insertedFiles, syncToken) {
    const statements = [];
    const updateRows = [...updatedFiles.values()];
    for (let i = 0; i < updateRows.length; i += SYNC_UPDATE_ROWS) {
        const rows = updateRows.slice(i, i + SYNC_UPDATE_ROWS);
        const values = rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const params = rows.flatMap(row => [
            row.message_id, row.fileName, row.mimetype, row.size, row.date,
            row.folder_id, row.file_id, row.storage_id, syncToken
        ]);
        params.push(userId);
        statements.push({
            sql: `WITH incoming(message_id, fileName, mimetype, size, date, folder_id, file_id, storage_id, remote_sync_token)
                  AS (VALUES ${values})
                  UPDATE files
                  SET fileName = incoming.fileName,
                      mimetype = incoming.mimetype,
                      size = incoming.size,
                      date = incoming.date,
                      folder_id = incoming.folder_id,
                      file_id = incoming.file_id,
                      storage_type = 'webdav',
                      storage_id = incoming.storage_id,
                      remote_sync_token = COALESCE(incoming.remote_sync_token, files.remote_sync_token)
                  FROM incoming
                  WHERE files.message_id = incoming.message_id AND files.user_id = ?`,
            params
        });
    }

    const newRows = [...insertedFiles.values()];
    for (let i = 0; i < newRows.length; i += SYNC_INSERT_ROWS) {
        const rows = newRows.slice(i, i + SYNC_INSERT_ROWS);
        const values = rows.map(() => "(?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, 'webdav', ?, ?, 0)").join(', ');
        const params = rows.flatMap(row => [
            row.message_id, row.fileName, row.mimetype, row.file_id, row.date,
            row.size, row.folder_id, userId, row.storage_id, syncToken
        ]);
        statements.push({
            sql: `INSERT INTO files
                  (message_id, fileName, mimetype, file_id, thumb_file_id, tg_message_id,
                   date, size, folder_id, user_id, storage_type, storage_id, remote_sync_token, is_deleted)
                  VALUES ${values}`,
            params
        });
    }

    for (let i = 0; i < statements.length; i += data.SQL_CHUNK_SIZE) {
        const chunk = statements.slice(i, i + data.SQL_CHUNK_SIZE);
        if (typeof db.runBatch === 'function') {
            await db.runBatch(chunk);
        } else {
            await Promise.all(chunk.map(({ sql, params }) => db.run(sql, params)));
        }
    }
}

/**
 * Reconcile a live WebDAV directory listing with its per-user local file mirrors.
 * Remote entries are still read on every browse; only the local database work is grouped.
 */
export async function syncMountedWebDAVFiles(db, {
    folder,
    userId,
    targetMount,
    files = [],
    now = Date.now(),
    syncToken = null,
    resolveMountContext = async () => null,
    preferCurrentSource = true,
    fallbackForUnrelatedMount = false
}) {
    const fileKeys = new Set();
    const remoteFiles = [];
    for (const remote of files || []) {
        const key = toSafeStorageKey(remote.fileId || '');
        const name = data.sanitizeName(remote.name);
        if (!key || !name) continue;
        fileKeys.add(key);
        remoteFiles.push({ remote, key, name });
    }

    const sourceId = targetMount.sourceId;
    const uniqueKeys = [...new Set(remoteFiles.map(item => item.key))];
    const matchedRows = await readChunkedRows(uniqueKeys, chunk => {
        const order = preferCurrentSource
            ? 'ORDER BY CASE WHEN storage_id = ? THEN 0 ELSE 1 END, id'
            : 'ORDER BY id';
        const params = [userId, ...chunk, sourceId];
        if (preferCurrentSource) params.push(sourceId);
        return db.all(
            `SELECT id, ${data.SAFE_SELECT_MESSAGE_ID}, fileName, file_id, folder_id,
                    storage_id, storage_type, is_deleted, deleted_at
             FROM files
             WHERE user_id = ? AND file_id IN (${chunk.map(() => '?').join(',')})
               AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))
             ${order}`,
            params
        );
    });
    const localByKey = new Map();
    for (const row of matchedRows) {
        if (!localByKey.has(row.file_id)) localByKey.set(row.file_id, row);
    }

    const mountContextCache = new Map();
    const getCachedMountContext = folderId => {
        const key = String(folderId);
        if (!mountContextCache.has(key)) {
            mountContextCache.set(key, Promise.resolve(resolveMountContext(folderId)));
        }
        return mountContextCache.get(key);
    };

    // Files already in this directory need no extra ancestry lookup. Resolve any legacy/moved rows
    // in bounded parallel groups so a directory containing many unusual mirrors stays responsive.
    const otherFolderIds = [...new Set(remoteFiles
        .map(item => localByKey.get(item.key))
        .filter(row => row && !row.is_deleted && !row.deleted_at
            && String(row.folder_id) !== String(folder.id))
        .map(row => String(row.folder_id)))];
    for (let i = 0; i < otherFolderIds.length; i += SYNC_QUERY_CONCURRENCY) {
        await Promise.all(otherFolderIds.slice(i, i + SYNC_QUERY_CONCURRENCY)
            .map(folderId => getCachedMountContext(folderId)));
    }

    const fallbackNames = new Set();
    for (const item of remoteFiles) {
        const local = localByKey.get(item.key);
        if (!local) {
            item.disposition = 'fallback';
            fallbackNames.add(item.name);
            continue;
        }
        if (local.is_deleted || local.deleted_at) {
            item.disposition = 'ignore';
            continue;
        }

        const existingContext = String(local.folder_id) === String(folder.id)
            ? targetMount
            : await getCachedMountContext(local.folder_id);
        const sameMount = existingContext?.sourceId === sourceId
            && String(existingContext.mountRootId) === String(targetMount.mountRootId);
        if (sameMount) {
            item.disposition = 'matched';
            item.local = local;
        } else if (existingContext?.sourceId === sourceId || fallbackForUnrelatedMount) {
            item.disposition = 'fallback';
            fallbackNames.add(item.name);
        } else {
            item.disposition = 'ignore';
        }
    }

    const sameNameRows = await readChunkedRows([...fallbackNames], chunk => db.all(
        `SELECT id, ${data.SAFE_SELECT_MESSAGE_ID}, fileName, file_id, folder_id,
                storage_id, storage_type, is_deleted, deleted_at
         FROM files
         WHERE folder_id = ? AND user_id = ?
           AND fileName IN (${chunk.map(() => '?').join(',')})
           AND is_deleted = 0 AND deleted_at IS NULL
         ORDER BY id`,
        [folder.id, userId, ...chunk]
    ));

    const sameNameIndex = new Map();
    const indexedByMessageId = new Map();
    const compareRows = (a, b) => {
        if (!!a.syncNew !== !!b.syncNew) return a.syncNew ? 1 : -1;
        if (a.syncNew) return a.syncOrder - b.syncOrder;
        return Number(a.id) - Number(b.id);
    };
    const addToNameIndex = row => {
        if (String(row.folder_id) !== String(folder.id) || row.is_deleted || row.deleted_at) return;
        const messageId = String(row.message_id);
        if (indexedByMessageId.has(messageId)) return;
        const rows = sameNameIndex.get(row.fileName) || [];
        rows.push(row);
        rows.sort(compareRows);
        sameNameIndex.set(row.fileName, rows);
        indexedByMessageId.set(messageId, row);
    };
    const removeFromNameIndex = row => {
        const messageId = String(row.message_id);
        const indexed = indexedByMessageId.get(messageId);
        if (!indexed) return;
        const rows = sameNameIndex.get(indexed.fileName) || [];
        const remaining = rows.filter(candidate => String(candidate.message_id) !== messageId);
        if (remaining.length) sameNameIndex.set(indexed.fileName, remaining);
        else sameNameIndex.delete(indexed.fileName);
        indexedByMessageId.delete(messageId);
    };
    for (const row of sameNameRows) addToNameIndex(row);

    const updatedFiles = new Map();
    const insertedFiles = new Map();
    let syncNewOrder = 0;
    for (const item of remoteFiles) {
        if (item.disposition === 'ignore') continue;
        const { remote, key, name } = item;
        let local = item.disposition === 'matched' ? item.local : null;
        if (local && (local.is_deleted || local.deleted_at)) continue;

        const size = Number.isFinite(Number(remote.size)) ? Math.max(0, Math.floor(Number(remote.size))) : 0;
        const date = Number.isFinite(Number(remote.updatedAt)) && Number(remote.updatedAt) > 0
            ? Number(remote.updatedAt)
            : now;
        const mimetype = remote.contentType || 'application/octet-stream';
        if (!local) {
            local = sameNameIndex.get(name)?.[0] || null;
            if (local) {
                const belongsToSameSource = local.storage_id === sourceId
                    || (!local.storage_id && local.storage_type === 'webdav');
                if (!belongsToSameSource) continue;
            } else {
                local = {
                    id: null,
                    message_id: crypto.randomUUID(),
                    fileName: name,
                    file_id: key,
                    folder_id: folder.id,
                    user_id: userId,
                    storage_type: 'webdav',
                    storage_id: sourceId,
                    is_deleted: 0,
                    deleted_at: null,
                    syncNew: true,
                    syncOrder: syncNewOrder++
                };
            }
        }

        const changes = {
            fileName: name,
            mimetype,
            size,
            date,
            folder_id: folder.id,
            file_id: key,
            storage_type: 'webdav',
            storage_id: sourceId
        };
        removeFromNameIndex(local);
        Object.assign(local, changes);
        addToNameIndex(local);
        if (local.syncNew) insertedFiles.set(String(local.message_id), local);
        else updatedFiles.set(String(local.message_id), local);
    }

    await flushFileSync(db, userId, updatedFiles, insertedFiles, syncToken);
    return fileKeys;
}
