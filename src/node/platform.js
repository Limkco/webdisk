import { createReadStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

const MAX_BOUND_PARAMS = 100;
const KV_TABLE = '__webdisk_node_kv';
const MIME_TYPES = new Map([
    ['.avif', 'image/avif'], ['.css', 'text/css; charset=utf-8'], ['.gif', 'image/gif'],
    ['.html', 'text/html; charset=utf-8'], ['.ico', 'image/x-icon'], ['.jpeg', 'image/jpeg'],
    ['.jpg', 'image/jpeg'], ['.js', 'text/javascript; charset=utf-8'], ['.json', 'application/json; charset=utf-8'],
    ['.map', 'application/json; charset=utf-8'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'],
    ['.txt', 'text/plain; charset=utf-8'], ['.webp', 'image/webp'], ['.woff', 'font/woff'],
    ['.woff2', 'font/woff2'], ['.xml', 'application/xml; charset=utf-8']
]);

const toNumber = (value) => typeof value === 'bigint' ? Number(value) : Number(value || 0);

function normalizeParams(params) {
    if (params.length > MAX_BOUND_PARAMS) {
        throw new Error(`SQLite D1 adapter: too many bound parameters (${params.length} > ${MAX_BOUND_PARAMS})`);
    }
    return params.map((value) => {
        if (value === undefined) return null;
        if (typeof value === 'boolean') throw new TypeError("Type 'boolean' not supported for value");
        return value;
    });
}

class NodePreparedStatement {
    constructor(d1, sql, params = []) {
        this.d1 = d1;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        normalizeParams(params);
        return new NodePreparedStatement(this.d1, this.sql, params);
    }

    async first(columnName) {
        const statement = this.d1.sqlite.prepare(this.sql);
        const row = statement.get(...normalizeParams(this.params));
        if (row === undefined) return null;
        const plainRow = { ...row };
        return columnName === undefined ? plainRow : (plainRow[columnName] ?? null);
    }

    async all() {
        const statement = this.d1.sqlite.prepare(this.sql);
        const results = statement.all(...normalizeParams(this.params)).map(row => ({ ...row }));
        // SQLite cannot report rows scanned. Deliberately omit rows_read rather than
        // treating returned rows as an estimate of the work performed.
        return { success: true, results, meta: { duration: 0, size: 0 } };
    }

    async run() {
        return this.runSync();
    }

    runSync() {
        const statement = this.d1.sqlite.prepare(this.sql);
        const params = normalizeParams(this.params);
        const returnsRows = statement.columns().length > 0;
        let results = [];
        let changes = 0;
        let lastRowId = 0;

        if (returnsRows) {
            results = statement.all(...params).map(row => ({ ...row }));
            if (/^\\s*(?:INSERT|UPDATE|DELETE|REPLACE)\\b/i.test(this.sql)) {
                changes = toNumber(this.d1.sqlite.prepare('SELECT changes() AS changes').get().changes);
                lastRowId = toNumber(this.d1.sqlite.prepare('SELECT last_insert_rowid() AS id').get().id);
            }
        } else {
            const result = statement.run(...params);
            changes = toNumber(result.changes);
            lastRowId = toNumber(result.lastInsertRowid);
        }

        return {
            success: true,
            ...(returnsRows ? { results } : {}),
            meta: {
                changes,
                last_row_id: lastRowId,
                duration: 0,
                size: 0,
                changed_db: changes > 0
            }
        };
    }
}

/** Open the SQLite-backed D1-compatible binding used by the standalone Node runtime. */
export async function createNodeD1(databasePath) {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) {
        throw new Error('The standalone Node.js server requires Node.js 22.13 or newer (node:sqlite).');
    }

    let DatabaseSync;
    try {
        ({ DatabaseSync } = await import('node:sqlite'));
    } catch (error) {
        throw new Error(`Unable to load the built-in node:sqlite module: ${error.message}`);
    }

    if (databasePath !== ':memory:') {
        const absolutePath = resolve(databasePath);
        await mkdir(dirname(absolutePath), { recursive: true });
        databasePath = absolutePath;
    }

    const sqlite = new DatabaseSync(databasePath);
    sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    const d1 = {
        sqlite,
        prepare(sql) {
            return new NodePreparedStatement(d1, String(sql));
        },
        async batch(statements) {
            sqlite.exec('BEGIN IMMEDIATE');
            try {
                const results = statements.map((statement) => {
                    if (!(statement instanceof NodePreparedStatement) || statement.d1 !== d1) {
                        throw new TypeError('Node D1 batch expects prepared statements from the same database');
                    }
                    return statement.runSync();
                });
                sqlite.exec('COMMIT');
                return results;
            } catch (error) {
                try { sqlite.exec('ROLLBACK'); } catch { /* Keep the original error. */ }
                throw error;
            }
        },
        close() {
            sqlite.close();
        }
    };

    sqlite.exec(`
        CREATE TABLE IF NOT EXISTS ${KV_TABLE} (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            expires_at INTEGER
        )
    `);
    return d1;
}

/** A small Cloudflare KV-compatible adapter stored in the same SQLite file as D1. */
export class NodeKV {
    constructor(d1) {
        this.d1 = d1;
    }

    async get(key, options = {}) {
        const name = String(key);
        const row = this.d1.sqlite.prepare(
            `SELECT value, expires_at FROM ${KV_TABLE} WHERE key = ?`
        ).get(name);
        if (!row) return null;
        if (row.expires_at !== null && Number(row.expires_at) <= Date.now()) {
            this.d1.sqlite.prepare(`DELETE FROM ${KV_TABLE} WHERE key = ?`).run(name);
            return null;
        }

        const value = String(row.value);
        switch (options?.type || 'text') {
            case 'json': return JSON.parse(value);
            case 'text': return value;
            case 'arrayBuffer': {
                const bytes = new TextEncoder().encode(value);
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            }
            case 'stream': return Readable.toWeb(Readable.from([Buffer.from(value)]));
            default: throw new TypeError(`Unsupported KV value type: ${options.type}`);
        }
    }

    async put(key, value, options = {}) {
        const name = String(key);
        const raw = typeof value === 'string' ? value : String(value);
        let expiresAt = null;
        if (Number.isFinite(Number(options.expirationTtl)) && Number(options.expirationTtl) > 0) {
            expiresAt = Date.now() + Number(options.expirationTtl) * 1000;
        } else if (Number.isFinite(Number(options.expiration)) && Number(options.expiration) > 0) {
            expiresAt = Number(options.expiration) * 1000;
        }
        this.d1.sqlite.prepare(`
            INSERT INTO ${KV_TABLE} (key, value, expires_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
        `).run(name, raw, expiresAt);
    }

    async delete(key) {
        this.d1.sqlite.prepare(`DELETE FROM ${KV_TABLE} WHERE key = ?`).run(String(key));
    }

    async list(options = {}) {
        const prefix = String(options.prefix || '');
        const escapeLike = (value) => value.replace(/[\\%_]/g, character => `\\${character}`);
        const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
        const offset = Math.max(0, Number.parseInt(options.cursor, 10) || 0);
        const rows = this.d1.sqlite.prepare(`
            SELECT key, expires_at FROM ${KV_TABLE}
            WHERE key LIKE ? ESCAPE '\\' AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY key LIMIT ? OFFSET ?
        `).all(`${escapeLike(prefix)}%`, Date.now(), limit + 1, offset);
        const listComplete = rows.length <= limit;
        const visibleRows = rows.slice(0, limit);
        return {
            keys: visibleRows.map(row => ({
                name: String(row.key),
                ...(row.expires_at === null ? {} : { expiration: Math.floor(Number(row.expires_at) / 1000) })
            })),
            list_complete: listComplete,
            cursor: listComplete ? '' : String(offset + visibleRows.length)
        };
    }
}

function resolveAssetPaths(root, pathname) {
    const decoded = decodeURIComponent(pathname);
    const normalized = decoded.startsWith('/') ? decoded.slice(1) : decoded;
    const candidates = normalized.endsWith('/')
        ? [join(normalized, 'index.html')]
        : [normalized, `${normalized}.html`, join(normalized, 'index.html')];

    return candidates
        .map(candidate => resolve(root, candidate || 'index.html'))
        .filter(target => {
            const rel = relative(root, target);
            return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
        });
}

/** Cloudflare Pages-style static binding with clean-URL .html fallbacks. */
export function createNodeAssetsBinding(directory = 'public') {
    const root = resolve(directory);
    return {
        async fetch(request) {
            if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Not Found', { status: 404 });

            let targets;
            try {
                targets = resolveAssetPaths(root, new URL(request.url).pathname);
            } catch {
                return new Response('Bad Request', { status: 400 });
            }

            let target = null;
            let info = null;
            for (const candidate of targets) {
                try {
                    const candidateInfo = await stat(candidate);
                    if (!candidateInfo.isFile()) continue;
                    target = candidate;
                    info = candidateInfo;
                    break;
                } catch { /* Try the clean-URL and index.html fallbacks. */ }
            }
            if (!target || !info) return new Response('Not Found', { status: 404 });

            const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
            const headers = new Headers({
                'Accept-Ranges': 'bytes',
                'Content-Length': String(info.size),
                'Content-Type': MIME_TYPES.get(extname(target).toLowerCase()) || 'application/octet-stream',
                'ETag': etag,
                'Last-Modified': info.mtime.toUTCString(),
                'Cache-Control': extname(target).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600'
            });
            if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });

            let start = 0;
            let end = info.size - 1;
            let status = 200;
            const range = request.headers.get('range');
            if (range && info.size > 0) {
                const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
                if (!match) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
                if (match[1] === '') {
                    const suffix = Number(match[2]);
                    start = Math.max(0, info.size - suffix);
                } else {
                    start = Number(match[1]);
                    end = match[2] === '' ? info.size - 1 : Math.min(Number(match[2]), info.size - 1);
                }
                if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= info.size || end < start) {
                    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
                }
                status = 206;
                headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`);
                headers.set('Content-Length', String(end - start + 1));
            }

            const body = request.method === 'HEAD'
                ? null
                : Readable.toWeb(createReadStream(target, status === 206 ? { start, end } : undefined));
            return new Response(body, { status, headers });
        }
    };
}

/** Create the Cloudflare-shaped bindings for a self-hosted Node process. */
export async function createNodeBindings({
    env = process.env,
    dataDirectory = env.NODE_DATA_DIR || 'data',
    databasePath = env.NODE_DB_PATH || join(dataDirectory, 'webdisk.sqlite'),
    assetsDirectory = env.NODE_ASSETS_DIR || 'public'
} = {}) {
    const storageRoot = resolve(env.NODE_STORAGE_ROOT || join(dataDirectory, 'storage'));
    const d1 = await createNodeD1(databasePath);
    const kv = new NodeKV(d1);
    const platformEnv = {
        DB: d1,
        CONFIG_KV: kv,
        ASSETS: createNodeAssetsBinding(assetsDirectory),
        NODE_STORAGE_ROOT: storageRoot,
        NODE_SELF_HOSTED: true
    };

    for (const key of [
        'ALLOW_REGISTRATION', 'BACKUP_ENCRYPTION_KEY', 'INITIAL_ADMIN_PASSWORD', 'SESSION_SECRET',
        'SETUP_TOKEN', 'TG_BOT_TOKEN', 'TG_CHAT_ID', 'TRASH_RETENTION_DAYS', 'D1_READ_DIAGNOSTICS'
    ]) {
        if (env[key] !== undefined) platformEnv[key] = String(env[key]);
    }

    return {
        env: platformEnv,
        close() {
            d1.close();
        }
    };
}
