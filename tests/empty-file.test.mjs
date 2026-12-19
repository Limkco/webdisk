import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { createZipStream } from '../src/zip.js';

// 回归测试：「新建文本文件」上传 0 字节文件时，后端旧实现会直接返回
// “文件内容为空”，导致创建必然失败。修复后空文件只在数据库登记
// （size = 0、file_id = ''），不向存储后端写入对象（Telegram 拒绝空文件），
// 读取/保存/打包路径都要能正确处理这种记录。
//
// 覆盖上传 / 在线编辑保存时，旧对象不再直接回收，而是归档为版本历史，
// 因此这里同时验证“旧对象先进入版本历史，删除版本后才真正回收”。

const fileRows = (app) => app.d1.query(
    `SELECT CAST(message_id AS TEXT) AS message_id, fileName, size, file_id, storage_type FROM files ORDER BY id ASC`
);

test('新建文本文件（0 字节）→ 在线编辑保存 → 清空保存 全流程', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    // 1. 新建文本文件：上传 0 字节文件必须成功（旧实现返回“文件内容为空”）
    const created = await app.upload([{ name: 'note.txt', content: '' }]);
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), {
        success: true,
        results: [{ name: 'note.txt', success: true }]
    });

    let rows = fileRows(app);
    assert.equal(rows.length, 1);
    const file = rows[0];
    assert.equal(file.size, 0);
    assert.equal(file.file_id, '', '空文件不应在存储后端创建对象');
    assert.equal(webdav.objects.size, 0, '空文件不应向存储后端写入对象');
    assert.equal(webdav.requests.filter(r => r.method === 'PUT').length, 0);
    assert.equal(webdav.requests.filter(r => r.method === 'DELETE').length, 0);

    // 2. 下载 / 预览空文件：200 + 空内容，且不请求存储后端
    const emptyDownload = await app.request(`/download/proxy/${file.message_id}`);
    assert.equal(emptyDownload.status, 200);
    assert.equal(await emptyDownload.text(), '');
    assert.match(emptyDownload.headers.get('content-disposition') || '', /note\.txt/);

    const thumbnail = await app.request(`/api/thumbnail/${file.message_id}`);
    assert.equal(thumbnail.status, 404);
    assert.equal(webdav.requests.filter(r => r.method === 'GET').length, 0);

    // 3. 在线编辑保存：内容写入存储后端
    const saved = await app.save(file.message_id, 'hello world');
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.success, true);
    assert.equal(savedBody.size, 11);
    assert.match(savedBody.operationId, /^[0-9a-f-]{36}$/i);
    assert.equal(savedBody.state, 'committed');
    assert.equal(webdav.objects.size, 1);
    rows = fileRows(app);
    assert.equal(rows[0].size, 11);
    assert.ok(rows[0].file_id, '保存内容后应指向存储对象');

    const download = await app.request(`/download/proxy/${file.message_id}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'hello world');

    // 4. 清空内容再次保存：不写存储后端；旧对象归档为版本（可恢复）
    const cleared = await app.save(file.message_id, '');
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json();
    assert.equal(clearedBody.success, true);
    assert.equal(clearedBody.size, 0);
    assert.match(clearedBody.operationId, /^[0-9a-f-]{36}$/i);
    assert.equal(clearedBody.state, 'committed');
    rows = fileRows(app);
    assert.equal(rows[0].file_id, '');
    assert.equal(rows[0].size, 0);
    await app.settle();
    assert.equal(webdav.objects.size, 1, '旧对象应保留为版本历史，而不是立刻删除');
    assert.equal(webdav.requests.filter(r => r.method === 'DELETE').length, 0);

    const afterClear = await app.request(`/download/proxy/${file.message_id}`);
    assert.equal(afterClear.status, 200);
    assert.equal(await afterClear.text(), '');

    // 5. 版本历史：旧内容可恢复；删除版本后对象才被回收
    const versionsRes = await app.request(`/api/file/versions?messageId=${file.message_id}`);
    const versionsBody = await versionsRes.json();
    assert.equal(versionsBody.success, true);
    assert.equal(versionsBody.versions.length, 1);
    assert.equal(versionsBody.versions[0].size, 11);

    const versionDownload = await app.request(
        `/api/file/version/download?messageId=${file.message_id}&versionId=${versionsBody.versions[0].id}`
    );
    assert.equal(versionDownload.status, 200);
    assert.equal(await versionDownload.text(), 'hello world');

    const deleted = await app.json('/api/file/version/delete', {
        messageId: file.message_id,
        versionId: versionsBody.versions[0].id
    });
    assert.deepEqual(await deleted.json(), { success: true });
    await app.settle();
    assert.equal(webdav.objects.size, 0, '删除版本后应回收旧存储对象');
    assert.ok(webdav.requests.some(r => r.method === 'DELETE'), '应向存储后端发起删除');
});

test('普通（非空）文件上传与覆盖为空文件', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    // 普通文件仍然写入存储后端
    const uploaded = await app.upload([{ name: 'doc.txt', content: 'abc' }]);
    assert.equal(uploaded.status, 200);
    assert.deepEqual(await uploaded.json(), {
        success: true,
        results: [{ name: 'doc.txt', success: true }]
    });
    assert.equal(webdav.objects.size, 1);
    let rows = fileRows(app);
    assert.equal(rows[0].size, 3);
    const oldKey = rows[0].file_id;
    assert.ok(oldKey);
    assert.equal(rows[0].storage_type, 'webdav', '应记录对象实际所在的存储后端');

    // 用 0 字节文件覆盖：记录变为空文件，旧对象归档为版本
    const overwritten = await app.upload([{ name: 'doc.txt', content: '' }], 'overwrite');
    assert.equal(overwritten.status, 200);
    assert.deepEqual(await overwritten.json(), {
        success: true,
        results: [{ name: 'doc.txt', success: true }]
    });
    rows = fileRows(app);
    assert.equal(rows.length, 1, '覆盖不应新增记录');
    assert.equal(rows[0].file_id, '');
    assert.equal(rows[0].size, 0);

    await app.settle();
    assert.equal(webdav.objects.size, 1, '旧对象应保留为版本历史');

    const download = await app.request(`/download/proxy/${rows[0].message_id}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), '');

    // 恢复版本：文件重新指向旧对象
    const versionsBody = await (await app.request(`/api/file/versions?messageId=${rows[0].message_id}`)).json();
    assert.equal(versionsBody.versions.length, 1);
    const restored = await app.json('/api/file/version/restore', {
        messageId: rows[0].message_id,
        versionId: versionsBody.versions[0].id
    });
    assert.deepEqual(await restored.json(), { success: true, size: 3 });
    rows = fileRows(app);
    assert.equal(rows[0].file_id, oldKey);
    assert.equal(rows[0].size, 3);
    const restoredDownload = await app.request(`/download/proxy/${rows[0].message_id}`);
    assert.equal(await restoredDownload.text(), 'abc');
});

test('Telegram 存储模式：新建空文本文件不调用 Telegram API', async (t) => {
    // Telegram Bot API 会拒绝 0 字节文件（"file must be non-empty"），
    // 所以空文件绝不能走 storage.upload —— 这里把 fetch 换成会失败的桩来验证。
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async (input) => {
        fetchCalls.push(String(input));
        throw new Error('Telegram API 不可达');
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: { storageMode: 'telegram', telegram: { botToken: '123456:TEST', chatId: '789' } } });
    t.after(() => app.d1.close());

    const created = await app.upload([{ name: 'note.txt', content: '' }]);
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), {
        success: true,
        results: [{ name: 'note.txt', success: true }]
    });
    let rows = fileRows(app);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].file_id, '');
    assert.deepEqual(fetchCalls, [], '空文件不应请求 Telegram API');

    // 对照：非空文件仍然走 Telegram，失败时如实返回错误
    const uploaded = await app.upload([{ name: 'doc.txt', content: 'abc' }]);
    assert.equal(uploaded.status, 200);
    const body = await uploaded.json();
    assert.equal(body.success, false);
    assert.equal(body.results[0].success, false);
    assert.equal(body.results[0].error, '无法连接 Telegram Bot API，请检查网络或 Bot 配置后重试。', '网络失败应返回安全且有用的原因');
    assert.ok(fetchCalls.some(url => url.includes('api.telegram.org')), '非空文件应请求 Telegram API');

    await app.settle();
});

test('Telegram Bot API 拒绝上传时把 description 返回给用户', async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
        ok: false,
        error_code: 403,
        description: 'Forbidden: token 123456:TEST for chat 789'
    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const uploaded = await app.upload([{ name: 'blocked.txt', content: 'payload' }]);
    assert.equal(uploaded.status, 200);
    const body = await uploaded.json();
    assert.equal(body.success, false);
    assert.equal(body.results[0].success, false);
    assert.equal(body.results[0].error, 'Telegram 上传失败（HTTP 403）：Forbidden: token [已隐藏] for chat [已隐藏]');
    assert.ok(!body.results[0].error.includes('123456:TEST'));
    assert.ok(!body.results[0].error.includes('789'));
    await app.settle();
});

test('Telegram 非 JSON 错误响应不向用户泄露原始响应内容', async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(
        '<html>upstream private host https://internal.example/diagnostics</html>',
        { status: 502, headers: { 'Content-Type': 'text/html' } }
    );
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const uploaded = await app.upload([{ name: 'upstream-error.txt', content: 'payload' }]);
    const body = await uploaded.json();
    const error = body.results[0].error;
    assert.equal(error, 'Telegram 上传失败（HTTP 502）：Telegram API 未提供具体原因');
    assert.ok(!error.includes('internal.example'));
    assert.ok(!error.includes('diagnostics'));
    await app.settle();
});

test('Telegram 图片上传跳过客户端缩略图，永久删除时清除原消息', async (t) => {
    const originalFetch = globalThis.fetch;
    const sentMessages = [];
    const deletedMessages = [];
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/sendDocument')) {
            const body = init.body;
            const document = body.get('document');
            const thumbnail = body.get('thumbnail');
            sentMessages.push({ documentName: document?.name, thumbnailName: thumbnail?.name || null });
            const messageId = 100 + sentMessages.length;
            return new Response(JSON.stringify({
                ok: true,
                result: {
                    message_id: messageId,
                    document: {
                        file_id: `tg-file-${messageId}`,
                        ...(thumbnail ? { thumbnail: { file_id: `tg-thumb-${messageId}` } } : {})
                    }
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('/deleteMessages')) {
            deletedMessages.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ ok: true, result: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        throw new Error(`Unexpected Telegram request: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const uploaded = await app.upload([{
        name: 'photo.jpg', content: 'original image', type: 'image/jpeg', thumb: 'small preview'
    }]);
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).success, true);
    assert.deepEqual(sentMessages, [{ documentName: 'photo.jpg', thumbnailName: null }],
        'Telegram 频道只应收到原文件，不应发送客户端生成的缩略图');

    const row = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'photo.jpg'`)[0];
    const deleted = await app.json('/api/delete', {
        files: [row.message_id], folders: [], permanent: true
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deletedMessages, [{ chat_id: '789', message_ids: [101] }],
        '删除时只需永久删除唯一的原文件消息');
    await app.settle();
});

test('Telegram 覆盖会清理旧聊天消息并保留可恢复版本', async t => {
    const originalFetch = globalThis.fetch;
    const sentMessageIds = [];
    const deletedMessageBatches = [];
    const filePayloads = new Map([['tg-file-99', 'older history']]);
    let nextMessageId = 100;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/sendDocument')) {
            const messageId = ++nextMessageId;
            sentMessageIds.push(messageId);
            filePayloads.set(`tg-file-${messageId}`, messageId === 101 ? 'old version' : 'new version');
            return new Response(JSON.stringify({ ok: true, result: {
                message_id: messageId,
                document: { file_id: `tg-file-${messageId}` }
            } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/getFile?file_id=')) {
            const fileId = new URL(url).searchParams.get('file_id');
            const content = filePayloads.get(fileId) || '';
            return new Response(JSON.stringify({ ok: true, result: {
                file_path: `files/${fileId}.bin`, file_size: Buffer.byteLength(content)
            } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/file/bot123456:TEST/files/')) {
            const fileId = url.split('/').pop().replace(/\.bin$/, '');
            return new Response(filePayloads.get(fileId) || '', {
                status: 200, headers: { 'Content-Type': 'text/plain', 'Content-Length': String((filePayloads.get(fileId) || '').length) }
            });
        }
        if (url.endsWith('/deleteMessages')) {
            const batch = JSON.parse(init.body);
            deletedMessageBatches.push(batch);
            return new Response(JSON.stringify({ ok: true, result: true }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
            });
        }
        throw new Error(`Unexpected Telegram request: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const first = await app.upload([{ name: 'report.txt', content: 'old version' }]);
    assert.equal((await first.json()).success, true);
    const originalRow = app.d1.query(
        `SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'report.txt'`
    )[0];
    assert.ok(originalRow);
    await app.db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, tg_message_id, storage_type, size, created_at)
         VALUES (?, ?, ?, ?, 'telegram', ?, ?)`,
        [originalRow.message_id, app.accounts.tester.id, 'tg-file-99', 99, 11, Date.now() - 1000]
    );

    const replacement = await app.upload([{ name: 'report.txt', content: 'new version' }], 'overwrite');
    const replacementBody = await replacement.json();
    assert.equal(replacement.status, 200);
    assert.equal(replacementBody.success, true, JSON.stringify(replacementBody));
    assert.deepEqual(sentMessageIds, [101, 102]);
    assert.deepEqual(deletedMessageBatches, [
        { chat_id: '789', message_ids: [99] },
        { chat_id: '789', message_ids: [101] }
    ], 'the prior history and current Telegram message are deleted after replacement succeeds');

    const currentRows = app.d1.query(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id, tg_message_id, size
         FROM files WHERE fileName = 'report.txt' AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
        [app.accounts.tester.id]
    );
    assert.equal(currentRows.length, 1, 'overwrite keeps one current file row');
    assert.equal(currentRows[0].message_id, originalRow.message_id);
    assert.equal(currentRows[0].file_id, 'tg-file-102');
    assert.equal(currentRows[0].tg_message_id, 102);
    assert.equal(currentRows[0].size, Buffer.byteLength('new version'));
    const retainedVersions = await app.db.all(
        'SELECT id, file_id, tg_message_id, size FROM file_versions WHERE message_id = ? ORDER BY id',
        [originalRow.message_id]
    );
    assert.equal(retainedVersions.length, 2, 'the previous current file and prior history remain as WebDisk versions');
    assert.deepEqual(retainedVersions.map(version => version.file_id), ['tg-file-99', 'tg-file-101']);
    assert.ok(retainedVersions.every(version => version.tg_message_id === null),
        'deleted Telegram chat messages are detached from the retained version records');

    const archivedCurrent = retainedVersions.find(version => version.file_id === 'tg-file-101');
    const historyDownload = await app.request(
        `/api/file/version/download?messageId=${originalRow.message_id}&versionId=${archivedCurrent.id}`
    );
    assert.equal(historyDownload.status, 200);
    assert.equal(await historyDownload.text(), 'old version', 'the Telegram file_id remains usable for version downloads');

    const restored = await app.json('/api/file/version/restore', {
        messageId: originalRow.message_id,
        versionId: archivedCurrent.id
    });
    assert.deepEqual(await restored.json(), { success: true, size: Buffer.byteLength('old version') });
    const restoredDownload = await app.request(`/download/proxy/${originalRow.message_id}`);
    assert.equal(await restoredDownload.text(), 'old version', 'the restored version remains downloadable without a live chat message');

    const overwrittenAgain = await app.upload([{ name: 'report.txt', content: 'after restore' }], 'overwrite');
    const overwrittenAgainBody = await overwrittenAgain.json();
    assert.equal(overwrittenAgainBody.success, true, JSON.stringify(overwrittenAgainBody));
    assert.deepEqual(sentMessageIds, [101, 102, 103]);
    assert.deepEqual(deletedMessageBatches.slice(2), [{ chat_id: '789', message_ids: [102] }],
        'a Telegram version restored without a chat message can be overwritten normally');
    await app.settle();
});

test('Telegram 覆盖时旧消息删除失败会恢复原索引并清理新消息', async t => {
    const originalFetch = globalThis.fetch;
    const sentMessageIds = [];
    const deletedMessageBatches = [];
    let nextMessageId = 200;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/sendDocument')) {
            const messageId = ++nextMessageId;
            sentMessageIds.push(messageId);
            return new Response(JSON.stringify({ ok: true, result: {
                message_id: messageId,
                document: { file_id: `tg-file-${messageId}` }
            } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('/deleteMessages')) {
            const batch = JSON.parse(init.body);
            deletedMessageBatches.push(batch);
            const result = batch.message_ids.includes(201) ? false : true;
            return new Response(JSON.stringify({ ok: result, result }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
            });
        }
        throw new Error(`Unexpected Telegram request: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const first = await app.upload([{ name: 'report.txt', content: 'old version' }]);
    assert.equal((await first.json()).success, true);
    const originalRow = app.d1.query(
        `SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'report.txt'`
    )[0];

    const replacement = await app.upload([{ name: 'report.txt', content: 'new version' }], 'overwrite');
    const replacementBody = await replacement.json();
    assert.equal(replacementBody.success, false);
    assert.equal(replacementBody.results[0].error,
        'Telegram 上传失败：无法删除覆盖前的旧消息，已恢复原文件');
    assert.deepEqual(sentMessageIds, [201, 202]);
    assert.deepEqual(deletedMessageBatches, [
        { chat_id: '789', message_ids: [201] },
        { chat_id: '789', message_ids: [202] }
    ], 'failed cleanup keeps the old message and removes the newly uploaded message');

    const current = await app.db.get(
        'SELECT file_id, tg_message_id, size FROM files WHERE message_id = ?', [originalRow.message_id]
    );
    assert.deepEqual(current, {
        file_id: 'tg-file-201', tg_message_id: 201, size: Buffer.byteLength('old version')
    });
    const retainedAfterFailure = await app.db.get(
        'SELECT file_id, tg_message_id FROM file_versions WHERE message_id = ?', [originalRow.message_id]
    );
    assert.deepEqual(retainedAfterFailure, { file_id: 'tg-file-201', tg_message_id: null },
        'the archived content remains available even when remote cleanup fails');
    await app.settle();
});

test('多 Telegram 源覆盖旧记录时，从旧文件所属的聊天删除消息', async t => {
    const originalFetch = globalThis.fetch;
    const sendRequests = [];
    const deleteRequests = [];
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/sendDocument')) {
            sendRequests.push(url);
            return new Response(JSON.stringify({ ok: true, result: {
                message_id: 301,
                document: { file_id: 'tg-file-new' }
            } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('/deleteMessages')) {
            const body = JSON.parse(init.body);
            deleteRequests.push({ url, body });
            return new Response(JSON.stringify({ ok: true, result: true }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
            });
        }
        throw new Error(`Unexpected Telegram request: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {
        defaultStorageId: 'telegram-b',
        storages: [
            { id: 'telegram-a', type: 'telegram', name: 'Chat A', enabled: true,
                config: { botToken: '123456:TOKEN_A', chatId: 'chat-a' } },
            { id: 'telegram-b', type: 'telegram', name: 'Chat B', enabled: true,
                config: { botToken: '123456:TOKEN_B', chatId: 'chat-b' } }
        ]
    } });
    t.after(() => app.d1.close());

    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['telegram-a', rootId]);
    await app.db.run(
        `INSERT INTO files (
            message_id, fileName, mimetype, file_id, tg_message_id, date, size,
            folder_id, user_id, storage_type, storage_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ['legacy-telegram-file', 'legacy.txt', 'text/plain', 'tg-file-old', 77,
            Date.now() - 1000, 9, rootId, userId, 'telegram']
    );

    const replacement = await app.upload([{ name: 'legacy.txt', content: 'replacement' }], 'overwrite');
    const body = await replacement.json();
    assert.equal(body.success, true, JSON.stringify(body));
    assert.ok(sendRequests[0]?.includes('TOKEN_A'), 'the replacement is uploaded to the folder source');
    assert.deepEqual(deleteRequests, [{
        url: 'https://api.telegram.org/bot123456:TOKEN_B/deleteMessages',
        body: { chat_id: 'chat-b', message_ids: [77] }
    }], 'an untagged legacy Telegram row resolves to its configured default source, not the upload target');

    const current = await app.db.get(
        'SELECT file_id, tg_message_id, storage_id FROM files WHERE message_id = ?', ['legacy-telegram-file']
    );
    assert.deepEqual(current, { file_id: 'tg-file-new', tg_message_id: 301, storage_id: 'telegram-a' });
    const retained = await app.db.get(
        'SELECT file_id, tg_message_id, storage_id FROM file_versions WHERE message_id = ?', ['legacy-telegram-file']
    );
    assert.deepEqual(retained, { file_id: 'tg-file-old', tg_message_id: null, storage_id: 'telegram-b' },
        'the old chat message is deleted while its file remains restorable from WebDisk history');
    await app.settle();
});

test('打包下载：空文件写入 0 字节条目，不请求存储后端', async () => {
    const downloaded = [];
    const storage = {
        async download(fileId) {
            downloaded.push(fileId);
            if (!fileId) throw new Error('不应为没有存储对象的文件发起下载');
            return { stream: new Blob(['hello']).stream() };
        }
    };

    const stream = createZipStream([
        { zipPath: 'empty.txt', size: 0, date: Date.now(), file_id: '', message_id: 'm1' },
        { zipPath: 'a.txt', size: 5, date: Date.now(), file_id: 'key-1', message_id: 'm2' }
    ], storage, 1);

    const chunks = [];
    const reader = stream.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
    }
    const zip = Buffer.concat(chunks);

    assert.deepEqual(downloaded, ['key-1'], '只有带存储对象的文件才应被下载');

    // End of Central Directory：条目数应为 2
    const eocd = zip.length - 22;
    assert.equal(zip.readUInt32LE(eocd), 0x06054b50);
    assert.equal(zip.readUInt16LE(eocd + 10), 2);

    // 第一个条目（empty.txt）的 Data Descriptor：CRC = 0、压缩/原始大小 = 0
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const firstNameLength = zip.readUInt16LE(26);
    assert.equal(zip.subarray(30, 30 + firstNameLength).toString(), 'empty.txt');
    const firstDescriptor = 30 + firstNameLength;
    assert.equal(zip.readUInt32LE(firstDescriptor), 0x08074b50);
    assert.equal(zip.readUInt32LE(firstDescriptor + 4), 0);
    assert.equal(zip.readUInt32LE(firstDescriptor + 8), 0);
    assert.equal(zip.readUInt32LE(firstDescriptor + 12), 0);

    // 第二个条目（a.txt）紧跟其后，内容为 hello
    const secondHeader = firstDescriptor + 16;
    assert.equal(zip.readUInt32LE(secondHeader), 0x04034b50);
    const secondNameLength = zip.readUInt16LE(secondHeader + 26);
    assert.equal(zip.subarray(secondHeader + 30, secondHeader + 30 + secondNameLength).toString(), 'a.txt');
    assert.equal(zip.subarray(secondHeader + 30 + secondNameLength, secondHeader + 30 + secondNameLength + 5).toString(), 'hello');
});

test('打包下载：按文件所在的后端分别读取（切换存储后端后旧文件仍可打包）', async () => {
    const calls = [];
    const current = { async download(fileId) { calls.push(['current', fileId]); return { stream: new Blob(['new']).stream() }; } };
    const legacy = { async download(fileId) { calls.push(['legacy', fileId]); return { stream: new Blob(['old']).stream() }; } };
    const resolveStorage = (file) => (file.storage_type === 's3' ? legacy : current);

    const stream = createZipStream([
        { zipPath: 'old.txt', size: 3, date: Date.now(), file_id: 'old-key', storage_type: 's3' },
        { zipPath: 'new.txt', size: 3, date: Date.now(), file_id: 'new-key', storage_type: 'webdav' }
    ], current, 1, resolveStorage);

    const reader = stream.getReader();
    while (true) {
        const { done } = await reader.read();
        if (done) break;
    }
    assert.deepEqual(calls, [['legacy', 'old-key'], ['current', 'new-key']]);
});
