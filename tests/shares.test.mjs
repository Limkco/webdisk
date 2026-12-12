import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 第一梯队 ④：分享增强（多条链接、子目录浏览、访问/下载统计、下载次数上限、密码）

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    // 记录类开关默认关闭，这里显式打开才能断言用量写入
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint }, metricsEnabled: true } });
    t.after(() => app.d1.close());

    await app.upload([{ name: 'root.txt', content: 'root-file' }]);
    const folderRes = await app.json('/api/folder/create', { name: 'sub', parentId: app.encryptedRootId });
    assert.equal(folderRes.status, 200);
    const subId = app.d1.query(`SELECT id FROM folders WHERE name = 'sub'`)[0].id;
    const innerRes = await app.json('/api/folder/create', { name: 'inner', parentId: app.encryptId(subId) });
    assert.equal(innerRes.status, 200);
    const innerId = app.d1.query(`SELECT id FROM folders WHERE name = 'inner'`)[0].id;
    await app.upload([{ name: 'child.txt', content: 'child-file' }], 'rename', { folderId: subId });
    await app.upload([{ name: 'deep.txt', content: 'deep-file' }], 'rename', { folderId: innerId });

    const fileId = (name) => app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?`, [name])[0].message_id;
    return { app, webdav, subId, innerId, fileId };
}

const createShare = async (app, body) => {
    const res = await app.json('/api/share/create', body);
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    return res.json();
};

test('同一文件可以创建多条分享链接，各自独立统计与撤销', async (t) => {
    const { app, fileId } = await setup(t);
    const id = fileId('root.txt');

    const a = await createShare(app, { itemType: 'file', itemId: id, expiresIn: '24h' });
    const b = await createShare(app, { itemType: 'file', itemId: id, expiresIn: '7d', maxDownloads: 1 });
    assert.notEqual(a.token, b.token);

    const list = await (await app.request('/api/shares')).json();
    assert.equal(list.length, 2);
    const entryB = list.find(s => s.token === b.token);
    assert.equal(entryB.maxDownloads, 1);
    assert.equal(entryB.hasPassword, false);
    assert.equal(entryB.expired, false);
    assert.equal(entryB.link, `/share/view/file/${b.token}`);

    // 访问计数（后台异步写入，读取前先等待）
    const firstView = await (await app.anonymous(`/api/public/share/${a.token}`)).json();
    assert.equal(firstView.type, 'file');
    assert.equal(firstView.name, 'root.txt');
    await app.settle();
    assert.equal(app.d1.query(`SELECT view_count FROM shares WHERE token = ?`, [a.token])[0].view_count, 1);
    await app.anonymous(`/api/public/share/${a.token}`);
    await app.settle();
    const infoA2 = await (await app.anonymous(`/api/public/share/${a.token}`)).json();
    assert.equal(infoA2.viewCount, 2);
    assert.equal(infoA2.downloadCount, 0);
    assert.equal(infoA2.remaining, null);

    // 下载计数 + 上限
    const downloadB = await app.anonymous(`/share/download/${b.token}`);
    assert.equal(downloadB.status, 200);
    assert.equal(await downloadB.text(), 'root-file');
    const limited = await app.anonymous(`/share/download/${b.token}`);
    assert.equal(limited.status, 403);
    assert.match(await limited.text(), /上限/);

    // 预览不扣次数
    const preview = await app.anonymous(`/share/preview/${b.token}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-disposition'), 'inline');

    // 撤销单条链接，另一条仍然有效
    const revoked = await app.json('/api/share/cancel', { token: a.token });
    assert.deepEqual(await revoked.json(), { success: true, removed: 1 });
    assert.equal((await app.anonymous(`/api/public/share/${a.token}`)).status, 404);
    assert.equal((await app.anonymous(`/api/public/share/${b.token}`)).status, 200);

    // 按项目撤销剩余链接
    const revokedAll = await app.json('/api/share/cancel', { itemType: 'file', itemId: id });
    assert.deepEqual(await revokedAll.json(), { success: true, removed: 1 });
    assert.equal((await app.request('/api/shares')).status, 200);
    assert.deepEqual(await (await app.request('/api/shares')).json(), []);
});

test('撤销存储源读取权限后，已有公开分享链接也停止提供文件', async (t) => {
    const { app, fileId } = await setup(t);
    const permissions = { ...DEFAULT_USER_PERMISSIONS, storageManage: true };
    await app.db.run('UPDATE users SET is_admin = 0, permissions = ? WHERE id = ?', [
        JSON.stringify(permissions), app.accounts.tester.id
    ]);
    const share = await createShare(app, { itemType: 'file', itemId: fileId('root.txt') });

    assert.equal((await app.anonymous(`/api/public/share/${share.token}`)).status, 200);
    assert.equal((await app.anonymous(`/share/download/${share.token}`)).status, 200);

    permissions.storageRead = false;
    await app.db.run('UPDATE users SET permissions = ? WHERE id = ?', [
        JSON.stringify(permissions), app.accounts.tester.id
    ]);
    assert.equal((await app.anonymous(`/api/public/share/${share.token}`)).status, 404,
        'storageRead 关闭后不能通过分享 API 读取元数据');
    assert.equal((await app.anonymous(`/share/preview/${share.token}`)).status, 404,
        'storageRead 关闭后不能通过公开链接预览文件');
    assert.equal((await app.anonymous(`/share/download/${share.token}`)).status, 404,
        'storageRead 关闭后不能通过公开链接下载文件');
});

test('过期链接、已删除内容、加密目录都不可访问', async (t) => {
    const { app, subId, fileId } = await setup(t);
    const id = fileId('root.txt');
    const share = await createShare(app, { itemType: 'file', itemId: id, expiresIn: '1h' });

    app.d1.exec(`UPDATE shares SET expires_at = ${Date.now() - 1000} WHERE token = '${share.token}'`);
    assert.equal((await app.anonymous(`/api/public/share/${share.token}`)).status, 404);
    assert.equal((await app.anonymous(`/share/download/${share.token}`)).status, 404);

    // 自定义过期时间必须是未来
    const bad = await app.json('/api/share/create', { itemType: 'file', itemId: id, expiresIn: 'custom', customExpiresAt: Date.now() - 1 });
    assert.equal(bad.status, 400);

    // 永久有效
    const never = await createShare(app, { itemType: 'file', itemId: id, expiresIn: '0' });
    assert.equal(never.expiresAt, null);

    // 删除文件后链接失效
    const deleted = await app.json('/api/delete', { files: [id], folders: [] });
    assert.equal(deleted.status, 200);
    assert.equal((await app.anonymous(`/api/public/share/${never.token}`)).status, 404);

    // 加密目录及其内容不能创建分享
    const lock = await app.json('/api/folder/lock', { folderId: app.encryptId(subId), password: 'secret' });
    assert.equal(lock.status, 200);
    const lockedShare = await app.json('/api/share/create', { itemType: 'folder', itemId: subId });
    assert.equal(lockedShare.status, 403);
    const lockedFile = await app.json('/api/share/create', { itemType: 'file', itemId: fileId('child.txt') });
    assert.equal(lockedFile.status, 403);
});

test('密码保护：未解锁只返回名称，解锁后凭签名 Cookie 访问', async (t) => {
    const { app, fileId } = await setup(t);
    const share = await createShare(app, { itemType: 'file', itemId: fileId('root.txt'), password: 'pw123' });

    const locked = await (await app.anonymous(`/api/public/share/${share.token}`)).json();
    assert.deepEqual(locked, { isLocked: true, isUnlocked: false, name: 'root.txt', type: 'file' });
    assert.equal((await app.anonymous(`/share/download/${share.token}`)).status, 401);

    const wrong = await app.anonymous(`/api/public/share/${share.token}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'nope' })
    });
    assert.equal(wrong.status, 401);

    const ok = await app.anonymous(`/api/public/share/${share.token}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pw123' })
    });
    assert.equal(ok.status, 200);
    const cookie = (ok.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^share_auth_/);

    const unlocked = await app.anonymous(`/api/public/share/${share.token}`, { headers: { Cookie: cookie } });
    const body = await unlocked.json();
    assert.equal(body.type, 'file');
    assert.equal(body.name, 'root.txt');

    const download = await app.anonymous(`/share/download/${share.token}`, { headers: { Cookie: cookie } });
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'root-file');
});

test('文件夹分享：子目录浏览、面包屑、范围校验与打包下载', async (t) => {
    const { app, subId, innerId, fileId } = await setup(t);
    const share = await createShare(app, { itemType: 'folder', itemId: subId, expiresIn: '7d' });

    const root = await (await app.anonymous(`/api/public/share/${share.token}`)).json();
    assert.equal(root.type, 'folder');
    assert.equal(root.folderId, subId);
    assert.deepEqual(root.path, [{ id: subId, name: 'sub' }]);
    assert.deepEqual(root.folders.map(f => f.name), ['inner']);
    assert.deepEqual(root.files.map(f => f.fileName), ['child.txt']);
    assert.equal(root.zipUrl, `/share/download-folder/${share.token}?folder=${subId}`);
    // 不暴露存储内部字段
    assert.equal(root.files[0].file_id, undefined);
    assert.equal(root.files[0].user_id, undefined);

    const inner = await (await app.anonymous(`/api/public/share/${share.token}?folder=${innerId}`)).json();
    assert.deepEqual(inner.path, [{ id: subId, name: 'sub' }, { id: innerId, name: 'inner' }]);
    assert.deepEqual(inner.files.map(f => f.fileName), ['deep.txt']);

    // 分享范围之外的目录
    const outside = await app.anonymous(`/api/public/share/${share.token}?folder=${app.accounts.tester.rootId}`);
    assert.equal(outside.status, 404);

    // 子目录中的文件可以下载，范围外的文件不行
    const deep = await app.anonymous(`/share/download/${share.token}/${fileId('deep.txt')}`);
    assert.equal(deep.status, 200);
    assert.equal(await deep.text(), 'deep-file');
    const outsideFile = await app.anonymous(`/share/download/${share.token}/${fileId('root.txt')}`);
    assert.equal(outsideFile.status, 403);

    // 打包下载当前目录
    const before = app.d1.query(`SELECT download_count FROM shares WHERE token = ?`, [share.token])[0].download_count;
    const zip = await app.anonymous(`/share/download-folder/${share.token}?folder=${innerId}`);
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(bytes.readUInt32LE(0), 0x04034b50);
    assert.ok(bytes.includes(Buffer.from('deep.txt')));
    assert.ok(!bytes.includes(Buffer.from('child.txt')));
    const after = app.d1.query(`SELECT download_count FROM shares WHERE token = ?`, [share.token])[0].download_count;
    assert.equal(after, before + 1);

    // 分享根目录被删除 → 链接失效
    await app.json('/api/delete', { files: [], folders: [subId] });
    assert.equal((await app.anonymous(`/api/public/share/${share.token}`)).status, 404);
});

test('分享下载计入用量统计；加密子目录不会出现在分享内容中', async (t) => {
    const { app, subId, innerId, fileId } = await setup(t);
    const share = await createShare(app, { itemType: 'folder', itemId: subId });

    // 把 inner 设为加密目录
    const lock = await app.json('/api/folder/lock', { folderId: app.encryptId(innerId), password: 'secret' });
    assert.equal(lock.status, 200);

    const root = await (await app.anonymous(`/api/public/share/${share.token}`)).json();
    assert.deepEqual(root.folders, [], '加密子目录不应出现在分享内容中');
    assert.equal((await app.anonymous(`/share/download/${share.token}/${fileId('deep.txt')}`)).status, 403);

    const zip = await app.anonymous(`/share/download-folder/${share.token}`);
    assert.equal(zip.status, 200);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.ok(bytes.includes(Buffer.from('child.txt')));
    assert.ok(!bytes.includes(Buffer.from('deep.txt')));

    await app.settle();
    const metrics = await (await app.request('/api/user/metrics?days=1')).json();
    const today = metrics.series[0];
    assert.equal(today.shareDownload, 1);
});

test('纯文本文件分享链接直接返回原文（便于订阅客户端等非浏览器程序拉取）', async (t) => {
    const { app, fileId } = await setup(t);
    await app.upload([
        { name: 'pic.png', content: 'img', type: 'image/png' },
        { name: 'page.html', content: '<script>alert(1)</script>', type: 'text/html' }
    ]);

    const share = await createShare(app, { itemType: 'file', itemId: fileId('root.txt') });

    // 不带 Cookie、不带浏览器环境也能直接拿到原文
    const res = await app.anonymous(`/share/view/file/${share.token}`, { headers: { 'User-Agent': 'Clash/1.0' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(res.headers.get('content-disposition'), 'inline');
    assert.equal(await res.text(), 'root-file');

    // 直出原文不扣下载次数
    const info = await (await app.anonymous(`/api/public/share/${share.token}`)).json();
    assert.equal(info.downloadCount, 0);

    // 非文本文件仍然显示分享页
    const image = await createShare(app, { itemType: 'file', itemId: fileId('pic.png') });
    const imageRes = await app.anonymous(`/share/view/file/${image.token}`);
    assert.match(imageRes.headers.get('content-type') || '', /text\/html/);

    // 文本类型也强制 text/plain，避免分享的 .html 在本站执行脚本
    const html = await createShare(app, { itemType: 'file', itemId: fileId('page.html') });
    const htmlRes = await app.anonymous(`/share/view/file/${html.token}`);
    assert.match(htmlRes.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(await htmlRes.text(), '<script>alert(1)</script>');

    // 带密码的链接：未解锁时显示解锁页，解锁后直出原文
    const locked = await createShare(app, { itemType: 'file', itemId: fileId('root.txt'), password: 'pw123' });
    const lockedRes = await app.anonymous(`/share/view/file/${locked.token}`);
    assert.match(lockedRes.headers.get('content-type') || '', /text\/html/);

    const auth = await app.anonymous(`/api/public/share/${locked.token}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pw123' })
    });
    assert.equal(auth.status, 200);
    const cookie = (auth.headers.get('set-cookie') || '').split(';')[0];
    const unlockedRes = await app.anonymous(`/share/view/file/${locked.token}`, { headers: { Cookie: cookie } });
    assert.equal(await unlockedRes.text(), 'root-file');

    // 失效的 token 回退到分享页，由页面提示错误
    const missing = await app.anonymous('/share/view/file/does-not-exist');
    assert.equal(missing.status, 200);
    assert.match(missing.headers.get('content-type') || '', /text\/html/);
});

test('公开分享预览将活动内容作为纯文本返回并禁用脚本', async (t) => {
    const { app, fileId } = await setup(t);
    const script = "document.documentElement.dataset.pwned = 'yes';";
    await app.upload([{ name: 'payload.js', content: script, type: 'text/javascript' }]);
    const jsShare = await createShare(app, { itemType: 'file', itemId: fileId('payload.js') });

    const contents = [
        {
            name: 'landing.html',
            type: 'text/html',
            content: `<script src="/share/preview/${jsShare.token}"></script>`
        },
        {
            name: 'vector.svg',
            type: 'image/svg+xml',
            content: '<svg xmlns="http://www.w3.org/2000/svg"><script>document.documentElement.dataset.pwned="yes"</script></svg>'
        },
        {
            name: 'document.xhtml',
            type: 'application/xhtml+xml',
            content: '<html xmlns="http://www.w3.org/1999/xhtml"><script>document.documentElement.dataset.pwned="yes"</script></html>'
        },
        {
            name: 'document.xml',
            type: 'application/xml',
            content: '<?xml version="1.0"?><root>plain XML</root>'
        }
    ];
    await app.upload(contents);

    for (const { name, content } of contents) {
        const share = await createShare(app, { itemType: 'file', itemId: fileId(name) });
        const preview = await app.anonymous(`/share/preview/${share.token}`);
        assert.equal(preview.status, 200, `${name} remains previewable as content`);
        assert.match(preview.headers.get('content-type') || '', /^text\/plain(?:;|$)/i, `${name} must not be served with an active MIME type`);
        assert.equal(preview.headers.get('content-disposition'), 'inline');
        assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
        assert.match(preview.headers.get('content-security-policy') || '', /script-src 'none';/);
        assert.equal(await preview.text(), content);
    }

    const jsDownload = await app.anonymous(`/share/download/${jsShare.token}`);
    assert.equal(jsDownload.status, 200);
    assert.match(jsDownload.headers.get('content-type') || '', /^text\/javascript/i);
    assert.match(jsDownload.headers.get('content-disposition') || '', /^attachment;/i);
});
