// 测试用应用装配：真实 SQL（sql.js）+ 内存 KV + 假 WebDAV 存储后端。
import http from 'node:http';

import Database from '../../src/database.js';
import { hashAccountPassword } from '../../src/passwords.js';
import worker from '../../src/worker.js';
import { DEPLOY_VERSION } from '../../src/version.js';
import { initCrypto, encrypt } from '../../src/crypto.js';
import { invalidateConfigCache } from '../../src/config.js';
import { DEFAULT_USER_PERMISSIONS } from '../../src/permissions.js';
import { createSqliteD1 } from './sqlite-d1.mjs';

export const SECRET = 'test-secret-0123456789';
initCrypto(SECRET);

export const FileCtor = globalThis.File || (await import('node:buffer')).File;

// ---------------------------------------------------------------------------
// 极简 WebDAV 服务替身：记录收到的请求，支持 Range / HEAD，便于断言存储后端交互
// ---------------------------------------------------------------------------
export function startFakeWebDAV() {
    const objects = new Map();
    const directories = new Set(['/']);
    const objectTypes = new Map();
    const requests = [];
    const failures = new Map();
    const droppedResponses = new Map();
    const holds = new Map();
    let nextPutTruncation = null;

    const normalizePath = (value) => {
        const pathname = String(value || '/').split('?')[0].replace(/\/+$/, '') || '/';
        return pathname.startsWith('/') ? pathname : `/${pathname}`;
    };
    const failNext = (method, path, status = 503, body = '') => {
        const key = `${String(method).toUpperCase()} ${normalizePath(path)}`;
        failures.set(key, [...(failures.get(key) || []), { status, body }]);
    };
    const failNextMethod = (method, status = 503, body = '') => {
        const key = `${String(method).toUpperCase()} *`;
        failures.set(key, [...(failures.get(key) || []), { status, body }]);
    };
    const dropNextResponse = (method, path = '*') => {
        const normalizedPath = path === '*' ? '*' : normalizePath(path);
        const key = `${String(method).toUpperCase()} ${normalizedPath}`;
        droppedResponses.set(key, (droppedResponses.get(key) || 0) + 1);
    };
    const truncateNextPut = byteLength => {
        if (!Number.isSafeInteger(byteLength) || byteLength < 0) throw new TypeError('byteLength must be a non-negative integer');
        nextPutTruncation = byteLength;
    };
    const holdNext = (method, path) => {
        const key = `${String(method).toUpperCase()} ${normalizePath(path)}`;
        let releaseGate;
        let signalStarted;
        let released = false;
        const gate = new Promise(resolve => { releaseGate = resolve; });
        const started = new Promise(resolve => { signalStarted = resolve; });
        const queue = holds.get(key) || [];
        queue.push({ gate, signalStarted });
        holds.set(key, queue);
        return {
            started,
            release() {
                if (released) return;
                released = true;
                releaseGate();
            }
        };
    };
    const parentPath = (value) => {
        const path = normalizePath(value);
        const slash = path.lastIndexOf('/');
        return slash <= 0 ? '/' : path.slice(0, slash);
    };
    const ensureParents = (value) => {
        let current = parentPath(value);
        const missing = [];
        while (!directories.has(current) && current !== '/') {
            missing.push(current);
            current = parentPath(current);
        }
        for (const item of missing.reverse()) directories.add(item);
    };
    const escapeXml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
    })[char]);
    const responseFor = (path) => {
        const isDirectory = directories.has(path);
        const object = objects.get(path);
        if (!isDirectory && object === undefined) return '';
        const href = isDirectory && path !== '/' ? `${path}/` : path;
        const type = objectTypes.get(path) || 'application/octet-stream';
        return `<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop>` +
            `<D:resourcetype>${isDirectory ? '<D:collection/>' : ''}</D:resourcetype>` +
            `<D:getcontentlength>${object === undefined ? 0 : object.length}</D:getcontentlength>` +
            `<D:getcontenttype>${escapeXml(type)}</D:getcontenttype>` +
            `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` +
            `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    };

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            const body = Buffer.concat(chunks);
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            const path = normalizePath(req.url);
            const failureKey = `${req.method} ${path}`;
            const pendingHolds = holds.get(failureKey) || [];
            if (pendingHolds.length) {
                const hold = pendingHolds.shift();
                if (!pendingHolds.length) holds.delete(failureKey);
                hold.signalStarted();
                await hold.gate;
            }
            const methodFailureKey = `${req.method} *`;
            const matchedFailureKey = failures.has(failureKey) ? failureKey : methodFailureKey;
            const pendingFailures = failures.get(matchedFailureKey) || [];
            if (pendingFailures.length) {
                const failure = pendingFailures.shift();
                if (pendingFailures.length) failures.set(matchedFailureKey, pendingFailures);
                else failures.delete(matchedFailureKey);
                res.writeHead(failure.status, failure.body ? { 'Content-Type': 'application/xml; charset=utf-8' } : {});
                res.end(failure.body);
                return;
            }

            const exactDropKey = `${req.method} ${path}`;
            const wildcardDropKey = `${req.method} *`;
            const matchedDropKey = droppedResponses.has(exactDropKey) ? exactDropKey
                : (droppedResponses.has(wildcardDropKey) ? wildcardDropKey : null);
            let dropResponse = false;
            if (matchedDropKey) {
                const remaining = droppedResponses.get(matchedDropKey) - 1;
                dropResponse = true;
                if (remaining > 0) droppedResponses.set(matchedDropKey, remaining);
                else droppedResponses.delete(matchedDropKey);
            }

            switch (req.method) {
                case 'PROPFIND': {
                    if (!directories.has(path) && !objects.has(path)) { res.writeHead(404); res.end(); break; }
                    const depth = String(req.headers.depth || '0').toLowerCase();
                    const entries = [path];
                    if (directories.has(path) && depth !== '0') {
                        for (const dir of directories) {
                            if (dir === path) continue;
                            if (path === '/' ? dir.startsWith('/') : dir.startsWith(`${path}/`)) {
                                const relative = path === '/' ? dir.slice(1) : dir.slice(path.length + 1);
                                if (depth === 'infinity' || !relative.includes('/')) entries.push(dir);
                            }
                        }
                        for (const key of objects.keys()) {
                            if (path === '/' ? key.startsWith('/') : key.startsWith(`${path}/`)) {
                                const relative = path === '/' ? key.slice(1) : key.slice(path.length + 1);
                                if (depth === 'infinity' || !relative.includes('/')) entries.push(key);
                            }
                        }
                    }
                    const uniqueEntries = [...new Set(entries)];
                    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
                    res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${uniqueEntries.map(responseFor).join('')}</D:multistatus>`);
                    break;
                }
                case 'MKCOL': {
                    if (directories.has(path) || objects.has(path)) { res.writeHead(405); res.end(); break; }
                    if (!directories.has(parentPath(path))) { res.writeHead(409); res.end(); break; }
                    directories.add(path);
                    res.writeHead(201);
                    res.end();
                    break;
                }
                case 'PUT': {
                    if (req.headers['if-none-match'] === '*' && objects.has(path)) { res.writeHead(412); res.end(); break; }
                    ensureParents(path);
                    const storedBody = nextPutTruncation === null
                        ? body
                        : body.subarray(0, Math.min(body.length, nextPutTruncation));
                    nextPutTruncation = null;
                    objects.set(path, storedBody);
                    objectTypes.set(path, req.headers['content-type'] || 'application/octet-stream');
                    if (dropResponse) { res.destroy(); break; }
                    res.writeHead(201);
                    res.end();
                    break;
                }
                case 'GET':
                case 'HEAD': {
                    const object = objects.get(path);
                    if (object === undefined) { res.writeHead(404); res.end(); break; }

                    const range = req.headers.range;
                    const match = range && /^bytes=(\d*)-(\d*)$/.exec(range);
                    if (match && (match[1] !== '' || match[2] !== '')) {
                        const suffix = match[1] === '';
                        let start = suffix ? Math.max(0, object.length - Number(match[2])) : Number(match[1]);
                        let end = !suffix && match[2] !== '' ? Math.min(Number(match[2]), object.length - 1) : object.length - 1;
                        if (start > end || start >= object.length) {
                            res.writeHead(416, { 'Content-Range': `bytes */${object.length}` });
                            res.end();
                            break;
                        }
                        const part = object.subarray(start, end + 1);
                        res.writeHead(206, {
                            'Content-Type': objectTypes.get(path) || 'application/octet-stream',
                            'Content-Length': part.length,
                            'Content-Range': `bytes ${start}-${end}/${object.length}`,
                            'Accept-Ranges': 'bytes'
                        });
                        res.end(req.method === 'HEAD' ? undefined : part);
                        break;
                    }

                    res.writeHead(200, {
                        'Content-Type': objectTypes.get(path) || 'application/octet-stream',
                        'Content-Length': object.length,
                        'Accept-Ranges': 'bytes'
                    });
                    res.end(req.method === 'HEAD' ? undefined : object);
                    break;
                }
                case 'DELETE': {
                    const existed = objects.has(path) || directories.has(path);
                    objects.delete(path);
                    objectTypes.delete(path);
                    if (directories.has(path) && path !== '/') {
                        for (const key of [...objects.keys()]) if (key.startsWith(`${path}/`)) { objects.delete(key); objectTypes.delete(key); }
                        for (const dir of [...directories]) if (dir === path || dir.startsWith(`${path}/`)) directories.delete(dir);
                    }
                    res.writeHead(existed ? 204 : 404);
                    res.end();
                    break;
                }
                case 'MOVE':
                case 'COPY': {
                    let target = '';
                    try { target = normalizePath(new URL(req.headers.destination || '', 'http://localhost').pathname); } catch (e) { /* 保持空目标 */ }
                    const isDirectory = directories.has(path);
                    const exists = isDirectory || objects.has(path);
                    if (!exists || !target) { res.writeHead(404); res.end(); break; }
                    if (target === path || target.startsWith(`${path}/`)) { res.writeHead(409); res.end(); break; }
                    const targetExists = directories.has(target) || objects.has(target);
                    if (targetExists && String(req.headers.overwrite || 'T').toUpperCase() === 'F') { res.writeHead(412); res.end(); break; }
                    if (req.method === 'COPY' && isDirectory) { res.writeHead(501); res.end(); break; }

                    if (isDirectory) {
                        const dirEntries = [...directories].filter((dir) => dir === path || dir.startsWith(`${path}/`));
                        const objectEntries = [...objects.keys()].filter((key) => key.startsWith(`${path}/`));
                        for (const dir of dirEntries) directories.delete(dir);
                        for (const key of objectEntries) {
                            const next = `${target}${key.slice(path.length)}`;
                            objects.set(next, objects.get(key));
                            objectTypes.set(next, objectTypes.get(key));
                            objects.delete(key);
                            objectTypes.delete(key);
                        }
                        for (const dir of dirEntries) directories.add(`${target}${dir.slice(path.length)}`);
                        ensureParents(target);
                    } else if (req.method === 'COPY') {
                        objects.set(target, Buffer.from(objects.get(path)));
                        objectTypes.set(target, objectTypes.get(path));
                        ensureParents(target);
                    } else {
                        objects.set(target, objects.get(path));
                        objectTypes.set(target, objectTypes.get(path));
                        objects.delete(path);
                        objectTypes.delete(path);
                        ensureParents(target);
                    }
                    if (dropResponse) { res.destroy(); break; }
                    res.writeHead(targetExists ? 204 : 201);
                    res.end();
                    break;
                }
                default:
                    res.writeHead(405);
                    res.end();
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, objects, directories, requests, failNext, failNextMethod, dropNextResponse, holdNext, truncateNextPut, endpoint: `http://127.0.0.1:${port}` });
        });
    });
}

/**
 * 创建测试应用
 * @param {Object} options
 * @param {Object} options.config - 写入 KV 的配置对象
 * @param {Object} options.env    - 追加到 env 的绑定（如 R2、ALLOW_REGISTRATION）
 * @param {Array}  options.users  - [{ username, password, isAdmin, quota, session }]
 */
export async function createTestApp({ config = {}, env = {}, users = null } = {}) {
    const d1 = await createSqliteD1();
    const db = new Database(d1);
    // 建表/补列的迁移日志与测试无关，初始化期间静默 console
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
        await db.initDB();
    } finally {
        console.log = originalLog;
        console.warn = originalWarn;
    }

    const seedUsers = users || [{ username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' }];
    const accounts = {};
    for (const spec of seedUsers) {
        const password = spec.password ?? 'password123';
        const hash = await hashAccountPassword(password, 4);
        // Most legacy integration fixtures exercise write paths, so they retain a writable role;
        // pass DEFAULT_USER_PERMISSIONS explicitly when a test targets production defaults.
        const testPermissions = spec.permissions ?? { ...DEFAULT_USER_PERMISSIONS, storageManage: true };
        await db.run(
            `INSERT INTO users (username, password, is_admin, max_storage_bytes, permissions) VALUES (?, ?, ?, ?, ?)`,
            [spec.username, hash, spec.isAdmin ? 1 : 0, spec.quota ?? 1073741824, JSON.stringify(testPermissions)]
        );
        const row = await db.get(`SELECT id FROM users WHERE username = ?`, [spec.username]);
        await db.run(`INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES ('/', NULL, ?, 0)`, [row.id]);
        const root = await db.get(`SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL`, [row.id]);
        if (spec.session) {
            await db.run(
                `INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)`,
                [row.id, spec.session, Date.now() + 3600_000, Date.now(), 'node-test', '127.0.0.1']
            );
        }
        accounts[spec.username] = { id: row.id, rootId: root.id, token: spec.session || null, password };
    }

    const store = new Map([
        ['config', JSON.stringify(config)],
        ['system_deployed_version', DEPLOY_VERSION],
        ['last_maintenance_at', String(Date.now())]
    ]);
    const CONFIG_KV = {
        async get(key, options) {
            const value = store.has(key) ? store.get(key) : null;
            if (options && options.type === 'json') return value ? JSON.parse(value) : null;
            return value;
        },
        async put(key, value) { store.set(key, value); },
        async delete(key) { store.delete(key); }
    };

    const fullEnv = {
        DB: d1,
        CONFIG_KV,
        SESSION_SECRET: SECRET,
        ASSETS: { fetch: async () => new Response('page', { headers: { 'Content-Type': 'text/html' } }) },
        ...env
    };

    const pending = [];
    const ctx = {
        waitUntil(promise) { pending.push(Promise.resolve(promise)); },
        passThroughOnException() {}
    };

    const request = (path, init = {}) => {
        invalidateConfigCache(); // 配置有 15 秒进程内缓存，测试里每次强制重新加载
        const headers = new Headers(init.headers || {});
        const method = String(init.method || 'GET').toUpperCase();
        if (!headers.has('cookie')) headers.set('cookie', 'remember_me=test-token');
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers.has('origin')) {
            headers.set('origin', new URL(`http://localhost${path}`).origin);
        }
        return worker.fetch(new Request(`http://localhost${path}`, { ...init, headers }), fullEnv, ctx);
    };

    // 不带登录 Cookie 的请求（公开接口 / 登录流程）；调用方可以通过 headers.Cookie 显式传入 Cookie
    const anonymous = (path, init = {}) => {
        invalidateConfigCache();
        const headers = new Headers(init.headers || {});
        const method = String(init.method || 'GET').toUpperCase();
        if (!headers.has('cookie')) headers.set('cookie', '');
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers.has('origin')) {
            headers.set('origin', new URL(`http://localhost${path}`).origin);
        }
        return worker.fetch(new Request(`http://localhost${path}`, { ...init, headers }), fullEnv, ctx);
    };

    const json = (path, body, init = {}) => request(path, {
        ...init,
        method: init.method || 'POST',
        headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        body: JSON.stringify(body)
    });

    // encryptedRootId：放进 JSON 请求体；folderId：放进 URL 查询参数（已做 URL 编码）
    const encryptedRootId = encrypt(String(accounts[seedUsers[0].username].rootId));
    const folderId = encodeURIComponent(encryptedRootId);
    const encryptId = (id) => encrypt(String(id));

    const upload = (files, conflictMode = 'rename', opts = {}) => {
        const form = new FormData();
        for (const { name, content, type = 'text/plain', thumb = null } of files) {
            form.append('files', new FileCtor([content], name, { type }), name);
            if (thumb) form.append(`thumb_${form.getAll('files').length - 1}`, new FileCtor([thumb], `${name}.thumb.jpg`, { type: 'image/jpeg' }));
        }
        const target = opts.folderId ? encodeURIComponent(encryptId(opts.folderId)) : folderId;
        return request(`/upload?folderId=${target}&conflictMode=${conflictMode}`, { method: 'POST', body: form });
    };

    const save = (id, content, operationId = null) => json('/api/file/save', {
        id, content, ...(operationId ? { operationId } : {})
    });

    const settle = () => Promise.allSettled(pending);
    const closeDatabase = d1.close.bind(d1);
    d1.close = async () => {
        await settle();
        closeDatabase();
    };

    return { d1, db, env: fullEnv, kv: CONFIG_KV, accounts, request, anonymous, json, upload, save, settle, folderId, encryptedRootId, encryptId, pending };
}
