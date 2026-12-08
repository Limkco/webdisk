// 测试用应用装配：真实 SQL（sql.js）+ 内存 KV + 假 WebDAV 存储后端。
import http from 'node:http';
import bcrypt from 'bcryptjs';

import Database from '../../src/database.js';
import worker from '../../src/worker.js';
import { DEPLOY_VERSION } from '../../src/version.js';
import { initCrypto, encrypt } from '../../src/crypto.js';
import { invalidateConfigCache } from '../../src/config.js';
import { createSqliteD1 } from './sqlite-d1.mjs';

export const SECRET = 'test-secret-0123456789';
initCrypto(SECRET);

export const FileCtor = globalThis.File || (await import('node:buffer')).File;

// ---------------------------------------------------------------------------
// 极简 WebDAV 服务替身：记录收到的请求，支持 Range / HEAD，便于断言存储后端交互
// ---------------------------------------------------------------------------
export function startFakeWebDAV() {
    const objects = new Map();
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });

            switch (req.method) {
                case 'PROPFIND':
                    res.writeHead(207, { 'Content-Type': 'application/xml' });
                    res.end('<?xml version="1.0"?><multistatus xmlns="DAV:"></multistatus>');
                    break;
                case 'PUT':
                    objects.set(req.url, body);
                    res.writeHead(201);
                    res.end();
                    break;
                case 'GET':
                case 'HEAD': {
                    const object = objects.get(req.url);
                    if (!object) { res.writeHead(404); res.end(); break; }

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
                            'Content-Type': 'application/octet-stream',
                            'Content-Length': part.length,
                            'Content-Range': `bytes ${start}-${end}/${object.length}`,
                            'Accept-Ranges': 'bytes'
                        });
                        res.end(req.method === 'HEAD' ? undefined : part);
                        break;
                    }

                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': object.length,
                        'Accept-Ranges': 'bytes'
                    });
                    res.end(req.method === 'HEAD' ? undefined : object);
                    break;
                }
                case 'DELETE':
                    objects.delete(req.url);
                    res.writeHead(204);
                    res.end();
                    break;
                case 'COPY': {
                    // WebDAV COPY：把请求 URL 指向的对象复制到 Destination
                    let target = req.headers.destination || '';
                    try { target = new URL(target, 'http://localhost').pathname; } catch (e) { /* 保持原值 */ }
                    const source = objects.get(req.url);
                    if (!source || !target) { res.writeHead(404); res.end(); break; }
                    objects.set(target, Buffer.from(source));
                    res.writeHead(201);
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
            resolve({ server, objects, requests, endpoint: `http://127.0.0.1:${port}` });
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
        const hash = bcrypt.hashSync(spec.password || 'password123', 4);
        await db.run(
            `INSERT INTO users (username, password, is_admin, max_storage_bytes) VALUES (?, ?, ?, ?)`,
            [spec.username, hash, spec.isAdmin ? 1 : 0, spec.quota ?? 1073741824]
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
        accounts[spec.username] = { id: row.id, rootId: root.id, token: spec.session || null, password: spec.password || 'password123' };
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
        if (!headers.has('cookie')) headers.set('cookie', 'remember_me=test-token');
        return worker.fetch(new Request(`http://localhost${path}`, { ...init, headers }), fullEnv, ctx);
    };

    // 不带登录 Cookie 的请求（公开接口 / 登录流程）；调用方可以通过 headers.Cookie 显式传入 Cookie
    const anonymous = (path, init = {}) => {
        invalidateConfigCache();
        const headers = new Headers(init.headers || {});
        if (!headers.has('cookie')) headers.set('cookie', '');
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

    const save = (id, content) => json('/api/file/save', { id, content });

    const settle = () => Promise.allSettled(pending);

    return { d1, db, env: fullEnv, kv: CONFIG_KV, accounts, request, anonymous, json, upload, save, settle, folderId, encryptedRootId, encryptId, pending };
}
