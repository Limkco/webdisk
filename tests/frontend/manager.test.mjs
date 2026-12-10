// 前端冒烟测试：public/manager.js 的新增交互（范围选择、快捷键、收藏/标签、批量重命名、
// 版本历史、虚拟视图、预览、直链下载、分享弹窗、账户与安全、上传重试）
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, readPublic, stubAxios, tick } from './helpers.mjs';

test('manager.js：第二梯队功能的页面交互', async (t) => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    const calls = [];
    const responses = {
        'GET /api/folder/enc-root': { data: {
            contents: {
                folders: [{ id: 2, name: 'docs', encrypted_id: 'enc-2', type: 'folder', starred: 1, is_locked: 0 }],
                files: [
                    { message_id: 'f1', name: 'a.txt', fileName: 'a.txt', type: 'file', size: 10, date: 1700000000000, mimetype: 'text/plain', starred: 0, tags: '工作,重要' },
                    { message_id: 'f2', name: 'b.md', fileName: 'b.md', type: 'file', size: 20, date: 1700000001000, mimetype: 'text/markdown', starred: 1, tags: null },
                    { message_id: 'f3', name: 'c.png', fileName: 'c.png', type: 'file', size: 30, date: 1700000002000, mimetype: 'image/png', starred: 0, tags: null }
                ]
            },
            path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }]
        } },
        'GET /api/user/quota': { data: { used: 1024, max: 10240 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: true } },
        'GET /api/items/starred': { data: { folders: [], files: [{ message_id: 'f2', name: 'b.md', type: 'file', size: 20, date: 1, mimetype: 'text/markdown', starred: 1 }] } },
        'GET /api/items/recent': { data: { folders: [], files: [] } },
        'GET /api/tags': { data: { tags: [{ name: '工作', count: 2 }, { name: '重要', count: 1 }] } },
        'POST /api/item/meta': { data: { success: true } },
        'POST /api/rename/batch': { data: { success: true, results: [{ id: 'f1', type: 'file', success: true, name: 'x-a.md' }, { id: 'f2', type: 'file', success: false, message: '同名项目已存在' }] } },
        'GET /api/file/versions': { data: { success: true, current: { size: 20, date: 1700000000000 }, maxVersions: 10, versions: [{ id: 7, size: 12, createdAt: 1699999999000, storageType: 'webdav' }] } },
        'POST /api/file/version/restore': { data: { success: true } },
        'POST /api/file/version/delete': { data: { success: true } },
        'POST /api/file/versions/clear': { data: { success: true } },
        'GET /api/sessions': { data: { sessions: [
            { id: 1, createdAt: 1700000000000, expiresAt: 1800000000000, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', ip: '1.2.3.4', current: true },
            { id: 2, createdAt: 1700000000000, expiresAt: 1800000000000, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Firefox/121.0', ip: '5.6.7.8', current: false }
        ] } },
        'DELETE /api/sessions/2': { data: { success: true } },
        'POST /api/sessions/revoke-others': { data: { success: true } },
        'GET /api/2fa/status': { data: { enabled: false, backupCodesLeft: 0 } },
        'POST /api/2fa/setup': { data: { success: true, secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/webdisk:tester?secret=JBSWY3DPEHPK3PXP' } },
        'POST /api/2fa/enable': { data: { success: true, backupCodes: ['AAAAA-BBBBB', 'CCCCC-DDDDD'] } },
        'GET /api/user/metrics': { data: { series: [
            { day: '2026-12-01', upload: 1, uploadBytes: 100, download: 2, downloadBytes: 200, shareDownload: 0 },
            { day: '2026-12-02', upload: 0, uploadBytes: 0, download: 1, downloadBytes: 50, shareDownload: 1 }
        ] } },
        'GET /api/user/audit': { data: { logs: [{ id: 1, action: 'login', target: null, detail: null, ip: '1.2.3.4', created_at: 1700000000000 }] } },
        'GET /api/file/presign/f2': { data: { success: true, supported: true, url: 'https://s3.example.com/bucket/f2?sig=1' } },
        'GET /api/file/preview/f2': { data: '# Title' },
        'POST /api/share/create': { data: { success: true, token: 'tok', link: '/share/view/file/tok' } },
        'POST /api/file/check': { data: { exists: false } },
        'POST /upload': { data: { success: true, results: [{ name: 'new.txt', success: true }] } }
    };
    stubAxios(window, responses, calls);
    window.JSZip = function JSZip() {};
    window.confirm = () => true;
    window.alert = (msg) => calls.push(['ALERT', msg]);
    window.prompt = () => 'renamed.txt';

    // 先等 jsdom 自己的 DOMContentLoaded 结束，再执行脚本并手动触发，避免处理函数注册两次
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(20);

    const gridItems = () => [...document.querySelectorAll('#itemGrid .grid-item')];
    const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const contextMenu = (el) => el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const selectedIds = () => [...document.querySelectorAll('#itemGrid .grid-item.selected')].map(el => el.dataset.id);
    const show = (id) => { document.getElementById(id).style.display = 'block'; };
    const hide = (id) => { document.getElementById(id).style.display = 'none'; };

    await t.test('初始化渲染：星标、标签、管理员入口', () => {
        assert.equal(gridItems().length, 4, '应渲染 3 个文件 + 1 个文件夹');
        assert.ok(document.querySelector('#itemGrid .star-badge'), '收藏项应有星标');
        assert.equal(document.querySelectorAll('#itemGrid .tag-chip').length, 2, 'a.txt 应显示 2 个标签');
        assert.equal(document.getElementById('adminBtn').style.display, '', '管理员应显示后台入口');
    });

    await t.test('Shift 范围选择', () => {
        click(gridItems()[0]);
        click(gridItems()[2], { shiftKey: true });
        assert.deepEqual(selectedIds(), ['file:f1', 'file:f2', 'file:f3']);
    });

    await t.test('右键菜单：多选时出现批量重命名，隐藏单项操作', async () => {
        contextMenu(gridItems()[0]);
        await tick(80);
        assert.equal(document.getElementById('batchRenameBtn').style.display, 'flex');
        assert.equal(document.getElementById('starBtn').style.display, 'flex');
        assert.equal(document.getElementById('tagsBtn').style.display, 'none');
        assert.equal(document.getElementById('versionsBtn').style.display, 'none');
    });

    await t.test('键盘快捷键：Ctrl+A 全选、Esc 取消、输入框内不触发', () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
        assert.equal(selectedIds().length, 4);
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.equal(selectedIds().length, 0);

        const before = calls.length;
        document.getElementById('searchInput').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        assert.equal(calls.length, before, '输入框内按 Delete 不应触发任何操作');
    });

    await t.test('收藏切换', async () => {
        click(gridItems()[1]);
        contextMenu(gridItems()[1]);
        await tick(80);
        assert.match(document.getElementById('starBtn').textContent, /取消收藏/);
        click(document.getElementById('starBtn'));
        await tick(20);
        assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/item/meta' && c[2].starred === false && c[2].itemId === 'f2'));
    });

    await t.test('标签编辑', async () => {
        click(gridItems()[0]);
        contextMenu(gridItems()[0]);
        await tick(80);
        assert.equal(document.getElementById('tagsBtn').style.display, 'flex');
        click(document.getElementById('tagsBtn'));
        await tick(10);
        assert.equal(document.getElementById('tagsModal').style.display, 'block');
        assert.equal(document.getElementById('tagsInput').value, '工作, 重要');
        assert.equal(document.querySelectorAll('#tagsSuggestions .tag-chip').length, 2);
        click(document.getElementById('confirmTagsBtn'));
        await tick(10);
        assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/item/meta' && c[2].tags === '工作, 重要'));
        hide('tagsModal');
    });

    await t.test('批量重命名：前缀 / 查找替换 / 逐项结果', async () => {
        click(gridItems()[0]);
        click(gridItems()[1], { ctrlKey: true });
        click(document.getElementById('batchRenameBtn'));
        assert.equal(document.getElementById('batchRenameModal').style.display, 'block');
        assert.equal(document.querySelectorAll('#batchRenameList .batch-row').length, 2);

        document.getElementById('batchPrefix').value = 'x-';
        document.getElementById('batchFind').value = '.txt';
        document.getElementById('batchReplace').value = '.md';
        click(document.getElementById('batchApplyToolsBtn'));
        assert.deepEqual([...document.querySelectorAll('#batchRenameList input')].map(i => i.value), ['x-a.md', 'x-b.md']);

        click(document.getElementById('confirmBatchRenameBtn'));
        await tick(20);
        const batchCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/rename/batch');
        assert.deepEqual(JSON.parse(JSON.stringify(batchCall[2].items)), [
            { type: 'file', id: 'f1', name: 'x-a.md' },
            { type: 'file', id: 'f2', name: 'x-b.md' }
        ]);
        assert.match(document.querySelector('#batchRenameList .batch-result').textContent, /成功 1 项，失败 1 项/);
        hide('batchRenameModal');
    });

    await t.test('历史版本：列表、恢复', async () => {
        click(gridItems()[1]);
        contextMenu(gridItems()[1]);
        await tick(80);
        click(document.getElementById('versionsBtn'));
        await tick(20);
        assert.equal(document.getElementById('versionsModal').style.display, 'block');
        assert.equal(document.querySelectorAll('#versionsList .version-row').length, 1);
        assert.match(document.getElementById('versionsInfo').textContent, /最多保留最近 10 个历史版本/);
        assert.deepEqual([...document.querySelectorAll('#versionsList button')].map(b => b.textContent), ['下载', '恢复', '删除']);
        click(document.querySelectorAll('#versionsList button')[1]);
        await tick(20);
        assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/file/version/restore' && c[2].versionId === 7));
        hide('versionsModal');
    });

    await t.test('收藏视图与标签列表', async () => {
        click(document.getElementById('starredViewBtn'));
        await tick(20);
        assert.ok(calls.some(c => c[0] === 'GET' && c[1] === '/api/items/starred'));
        assert.equal(gridItems().length, 1);
        assert.ok(document.getElementById('starredViewBtn').classList.contains('active-view'));
        assert.equal(selectedIds().length, 0, '切换视图应清空选择');

        click(document.getElementById('tagsViewBtn'));
        await tick(20);
        assert.equal(document.querySelectorAll('#tagListBody .tag-chip').length, 2);
        hide('tagListModal');
    });

    await t.test('Markdown 预览', async () => {
        contextMenu(gridItems()[0]);
        await tick(80);
        click(document.getElementById('previewBtn'));
        await tick(20);
        assert.match(document.getElementById('modalContent').innerHTML, /markdown-body/);
        hide('previewModal');
    });

    await t.test('单文件下载优先使用预签名直链', async () => {
        click(gridItems()[0]);
        click(document.getElementById('downloadBtn'));
        await tick(20);
        assert.ok(calls.some(c => c[0] === 'GET' && c[1] === '/api/file/presign/f2'));
    });

    await t.test('分享弹窗：下载次数上限与二维码', async () => {
        click(gridItems()[0]);
        contextMenu(gridItems()[0]);
        await tick(80);
        click(document.getElementById('shareBtn'));
        document.getElementById('shareMaxDownloadsInput').value = '5';
        click(document.getElementById('confirmShareBtn'));
        await tick(20);
        const shareCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/share/create');
        assert.equal(shareCall[2].maxDownloads, 5);
        assert.match(document.getElementById('shareLinkContainer').textContent, /\/share\/view\/file\/tok$/);
        assert.equal(document.getElementById('shareQrContainer').innerHTML, '<svg id="qr"></svg>');
        hide('shareModal');
    });

    await t.test('账户与安全：会话 / 两步验证 / 用量 / 操作记录', async () => {
        click(document.getElementById('accountBtn'));
        await tick(20);
        assert.equal(document.getElementById('accountModal').style.display, 'block');
        assert.equal(document.querySelectorAll('#accountTabBody table tbody tr').length, 2);
        assert.match(document.getElementById('accountTabBody').textContent, /Chrome · Windows/);

        click(document.querySelector('[data-session-id="2"]'));
        await tick(20);
        assert.ok(calls.some(c => c[0] === 'DELETE' && c[1] === '/api/sessions/2'));

        click(document.querySelector('#accountTabs [data-tab="twofa"]'));
        await tick(20);
        assert.match(document.getElementById('accountTabBody').textContent, /两步验证未开启/);
        document.getElementById('twofaPassword').value = 'pw';
        click(document.getElementById('twofaSetupBtn'));
        await tick(20);
        assert.match(document.getElementById('twofaResult').innerHTML, /secret-code/);
        document.getElementById('twofaCode').value = '123456';
        click(document.getElementById('twofaEnableBtn'));
        await tick(20);
        assert.equal(document.querySelectorAll('#accountTabBody .backup-codes span').length, 2);

        click(document.querySelector('#accountTabs [data-tab="usage"]'));
        await tick(20);
        assert.equal(document.querySelectorAll('#accountTabBody .usage-col').length, 2);

        click(document.querySelector('#accountTabs [data-tab="audit"]'));
        await tick(20);
        assert.match(document.getElementById('accountTabBody').textContent, /login/);
        hide('accountModal');
    });

    await t.test('上传：网络错误后自动重试', async () => {
        click(document.getElementById('starredViewBtn')); // 回到目录视图
        await tick(20);

        let uploadAttempts = 0;
        const originalPost = window.axios.post;
        window.axios.post = async (url, body, config) => {
            if (url.startsWith('/upload')) {
                uploadAttempts++;
                if (uploadAttempts === 1) throw new Error('network'); // 第一次网络错误
                return { data: { success: true, results: [{ name: 'new.txt', success: true }] } };
            }
            return originalPost(url, body, config);
        };

        const file = new window.File(['hello'], 'new.txt', { type: 'text/plain' });
        Object.defineProperty(document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
        Object.defineProperty(document.getElementById('folderInput'), 'files', { value: [], configurable: true });
        document.getElementById('folderSelect').innerHTML = '<option value="enc-root">当前文件夹</option>';
        document.getElementById('uploadForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await tick(3000);

        assert.equal(uploadAttempts, 2, '网络错误后应自动重试一次');
        window.axios.post = originalPost;
        assert.ok(!calls.some(c => c[0] === 'ALERT'), '重试成功后不应弹失败提示');
    });

    assert.deepEqual(errors, [], '不应有任何脚本错误');
});

test('manager.js：共享挂载视图只允许打开/退出，内容区移动目标限定在授权范围', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    const calls = [];
    const received = { data: { folders: [
        { id: 40, name: 'Team - admin', type: 'folder', encrypted_id: 'enc-shared-1', isSharedMount: true, sharedBy: 'admin' },
        { id: 41, name: 'Docs - admin', type: 'folder', encrypted_id: 'enc-shared-2', isSharedMount: true, sharedBy: 'admin' }
    ] } };
    const responses = {
        'GET /api/folder/enc-root': { data: { contents: { folders: [], files: [] }, path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }] } },
        'GET /api/folder/enc-shared-1': { data: {
            contents: { folders: [], files: [{
                message_id: 'shared-file', name: 'shared.txt', fileName: 'shared.txt', type: 'file',
                size: 12, date: 1700000000000, mimetype: 'text/plain', starred: 0, tags: null
            }] },
            path: [
                { id: 1, name: '/', encrypted_id: 'enc-root' },
                { id: 40, name: 'Team - admin', encrypted_id: 'enc-shared-1' }
            ],
            sharedMount: { rootFolderId: 40, ownerName: 'admin' }
        } },
        'GET /api/user/quota': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 2, username: 'alice', isAdmin: false } },
        'GET /api/folders': { data: [
            { id: 1, name: '/', parent_id: null, encrypted_id: 'enc-root' },
            { id: 40, name: 'Team - admin', parent_id: 1, encrypted_id: 'enc-shared-1' },
            { id: 42, name: 'inside', parent_id: 40, encrypted_id: 'enc-inside' },
            { id: 2, name: 'Personal', parent_id: 1, encrypted_id: 'enc-personal' }
        ] },
        'GET /api/mount-shares/received': () => received,
        'POST /api/mount-shares/leave': { data: { success: true } }
    };
    stubAxios(window, responses, calls);
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(20);

    const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const contextMenu = (el) => el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const gridItems = () => [...document.querySelectorAll('#itemGrid .grid-item')];

    click(document.getElementById('sharedMountsViewBtn'));
    await tick(20);
    assert.equal(gridItems().length, 2);
    click(gridItems()[0]);
    contextMenu(gridItems()[0]);
    await tick(80);
    assert.equal(document.getElementById('openBtn').style.display, 'flex');
    assert.equal(document.getElementById('leaveMountShareBtn').style.display, 'flex');
    for (const id of ['moveBtn', 'renameBtn', 'deleteBtn', 'shareBtn', 'mountShareBtn']) {
        assert.equal(document.getElementById(id).style.display, 'none', `${id} must not mutate the alias from the received-shares list`);
    }

    click(document.getElementById('openBtn'));
    await tick(20);
    assert.equal(gridItems().length, 1);
    click(gridItems()[0]);
    contextMenu(gridItems()[0]);
    await tick(80);
    assert.equal(document.getElementById('moveBtn').style.display, 'flex', '共享内容可在授权范围内整理移动');
    assert.equal(document.getElementById('shareBtn').style.display, 'none');
    assert.equal(document.getElementById('deleteBtn').style.display, 'flex');
    assert.equal(document.getElementById('renameBtn').style.display, 'flex');
    click(document.getElementById('moveBtn'));
    await tick(80);
    const moveTreeText = document.getElementById('folderTree').textContent;
    assert.match(moveTreeText, /Team - admin/);
    assert.match(moveTreeText, /inside/);
    assert.doesNotMatch(moveTreeText, /Personal/, '移动选择器不能暴露共享授权范围外的目标');
    click(document.getElementById('cancelMoveBtn'));

    click(document.getElementById('sharedMountsViewBtn'));
    await tick(20);
    click(gridItems()[0]);
    click(gridItems()[1], { ctrlKey: true });
    contextMenu(gridItems()[0]);
    await tick(80);
    for (const id of ['openBtn', 'leaveMountShareBtn', 'moveBtn', 'deleteBtn']) {
        assert.equal(document.getElementById(id).style.display, 'none', `multi-select must not expose ${id} for shared aliases`);
    }

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    click(gridItems()[0]);
    contextMenu(gridItems()[0]);
    await tick(80);
    click(document.getElementById('leaveMountShareBtn'));
    await tick(20);
    assert.ok(calls.some(call => call[0] === 'POST' && call[1] === '/api/mount-shares/leave'));
    assert.deepEqual(errors, [], '共享视图交互不应产生脚本错误');
});

// 回归：切换“最近”视图后，双击文件必须能打开它（并记录访问），而不是被虚拟视图吞掉
test('manager.js：“最近”视图里双击文件能正常打开，且不会被当成目录跳转', async (t) => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    const calls = [];
    const responses = {
        'GET /api/folder/enc-root': { data: {
            contents: { folders: [], files: [] },
            path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }]
        } },
        'GET /api/user/quota': { data: { used: 0, max: 10240 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: false } },
        'GET /api/items/recent': { data: {
            folders: [],
            files: [
                { message_id: 'r1', name: 'photo.png', fileName: 'photo.png', type: 'file', size: 5, date: 1, mimetype: 'image/png' },
                { message_id: 'r2', name: 'note.txt', fileName: 'note.txt', type: 'file', size: 5, date: 2, mimetype: 'text/plain' }
            ]
        } },
        'GET /api/tags': { data: { tags: [] } },
        'GET /api/file/presign/r1': { data: { success: true, supported: false } }
    };
    stubAxios(window, responses, calls);
    window.confirm = () => true;
    window.alert = (msg) => calls.push(['ALERT', msg]);
    const opened = [];
    window.open = (url) => { opened.push(url); return null; };

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(20);

    const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const dblclick = (el) => el.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));

    click(document.getElementById('recentViewBtn'));
    await tick(20);
    const gridItems = () => [...document.querySelectorAll('#itemGrid .grid-item')];
    assert.equal(gridItems().length, 2, '最近视图应渲染文件');

    calls.length = 0;
    click(gridItems()[0]);
    dblclick(gridItems()[0]);
    await tick(20);

    // 图片：走单文件下载（后端记录访问）。不能去请求 /api/folder/*，那会把虚拟视图打回普通目录
    assert.deepEqual(calls.filter(c => c[0] === 'GET' && /^\/api\/folder\//.test(c[1])).map(c => c[1]), [],
        '虚拟视图里双击文件不应请求 /api/folder/*');
    assert.ok(calls.some(c => c[0] === 'GET' && c[1] === '/api/file/presign/r1'), '应触发下载');
    assert.ok(document.getElementById('breadcrumb').textContent.includes('最近访问'),
        '仍应停留在“最近访问”视图');

    // 文本文件：双击打开在线编辑器（编辑器读取文件时记录访问）
    click(gridItems()[1]);
    dblclick(gridItems()[1]);
    await tick(20);
    assert.deepEqual(opened.map(u => u.split('?')[0]), ['/editor.html'], '文本文件双击应打开在线编辑器');
    assert.deepEqual(errors, [], errors.join('\n'));
});

// 回归：打包下载只压缩一层。
// - 前端用 STORE（仅打包不压缩），因为 Cloudflare 会再压一次传输，且前端压缩大文件会卡死页面
// - 旧模块 file-operations.js 未接线、且用 DEFLATE，与主实现分叉，不应再存在
test('manager.js：打包下载使用 STORE（只打一层包），不再 DEFLATE', async () => {
    const managerSource = readPublic('manager.js');
    assert.match(managerSource, /compression:\s*"STORE"/, 'manager.js 的 JSZip 应使用 STORE');
    assert.ok(!/compression:\s*"DEFLATE"/.test(managerSource), 'manager.js 不应再出现 DEFLATE');

    assert.throws(() => readPublic('file-operations.js'),
        /ENOENT/, '未接线的分叉模块 file-operations.js 应已删除');
});
