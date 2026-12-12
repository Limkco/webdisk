import { BACKUP_LIMITS } from './backup.js';
import { normalizeMountPath, toSafeStorageKey } from './storage/keys.js';

const BACKUP_CONTENT_TYPE = 'application/vnd.webdisk.backup+json';

export function buildBackupObjectKey(path, fileName) {
    const normalizedPath = normalizeMountPath(typeof path === 'string' ? path : '');
    if (normalizedPath === null || normalizedPath === '/') throw new Error('备份目录路径无效');
    if (typeof fileName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(fileName) || fileName.includes('..')) {
        throw new Error('备份文件名无效');
    }
    const key = toSafeStorageKey(`${normalizedPath}/${fileName}`);
    if (!key) throw new Error('备份对象路径无效');
    return key;
}

export async function uploadBackupObject(storage, type, path, fileName, body) {
    if (type === 'telegram') {
        const result = await storage.upload(body, fileName, BACKUP_CONTENT_TYPE, 'system-backup', path);
        return { key: null, fileId: result.fileId, telegramMessageId: result.tgMessageId };
    }

    const key = buildBackupObjectKey(path, fileName);
    if (type === 's3') {
        const response = await storage.client.fetch(storage.objectUrl(key), {
            method: 'PUT',
            headers: { 'Content-Type': BACKUP_CONTENT_TYPE },
            body
        });
        if (!response.ok) throw new Error(`S3 备份上传失败：HTTP ${response.status}`);
        return { key, fileId: key, telegramMessageId: null };
    }
    if (type === 'webdav') {
        const parent = key.slice(0, key.lastIndexOf('/'));
        await storage.ensureDir(parent);
        const response = await fetch(storage.urlFor(key), {
            method: 'PUT',
            headers: storage.authHeaders({ 'Content-Type': BACKUP_CONTENT_TYPE }),
            body
        });
        if (!response.ok) throw new Error(`WebDAV 备份上传失败：HTTP ${response.status}`);
        return { key, fileId: key, telegramMessageId: null };
    }
    if (type === 'local') {
        const result = await storage.putObject(key, body, BACKUP_CONTENT_TYPE);
        return { key, fileId: result.fileId, telegramMessageId: null };
    }

    throw new Error('备份目标仅支持 S3、WebDAV、Node.js 本地文件系统或 Telegram');
}

export async function downloadBackupObject(storage, type, backup) {
    const fileId = type === 'telegram' ? backup.fileId : backup.key;
    if (!fileId) throw new Error('备份记录缺少远端对象 ID');
    const result = await storage.download(fileId, 0);
    if (!result || !result.stream) throw new Error('远端备份没有可读取的数据流');
    const declaredLength = Number(result.headers?.['Content-Length'] ?? result.headers?.['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > BACKUP_LIMITS.maxEnvelopeBytes) {
        throw new Error('远端备份文件超过安全大小上限');
    }

    const reader = result.stream.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            total += chunk.byteLength;
            if (total > BACKUP_LIMITS.maxEnvelopeBytes) {
                try { await reader.cancel(); } catch (e) { /* the size check remains authoritative */ }
                throw new Error('远端备份文件超过安全大小上限');
            }
            chunks.push(chunk);
        }
    } finally {
        try { reader.releaseLock(); } catch (e) { /* stream may already be released */ }
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

export async function deleteBackupObject(storage, type, backup) {
    if (type === 'telegram') {
        // Telegram history is intentionally append-only: even a configured retention limit
        // must never remove an older archive or discard its message/file IDs.
        throw new Error('Telegram 历史备份消息不会自动删除');
    }
    if (!backup.key) throw new Error('备份记录缺少远端对象路径');
    await storage.remove([{ file_id: backup.key }], [], 'system-backup');
}

export function backupContentType() {
    return BACKUP_CONTENT_TYPE;
}
