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
        'GET /api/storage/usage': { data: { used: 1024, max: 10240 } },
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
    assert.ok(calls.some(call => call[0] === 'GET' && call[1] === '/api/storage/usage'), '状态栏应读取全局存储源用量');
    assert.equal(document.getElementById('quotaUsed').textContent, '1 KB');
    assert.equal(document.getElementById('quotaMax').textContent, '10 KB');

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
        assert.equal(document.getElementById('taskStatusBar').classList.contains('cancelable'), false,
            '单文件直链下载不显示仅用于打包任务的取消按钮');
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

test('manager.js：登出按钮通过 POST 表单提交', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    stubAxios(window, {
        'GET /api/folder/root': { data: { contents: { folders: [], files: [] }, path: [{ id: 1, name: '/', encrypted_id: 'root' }] } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: true } }
    }, []);
    const submissions = [];
    window.HTMLFormElement.prototype.submit = function () {
        submissions.push({ method: this.method, action: this.getAttribute('action'), hidden: this.hidden });
    };

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);
    document.getElementById('logoutBtn').click();

    assert.deepEqual(submissions, [{ method: 'post', action: '/logout', hidden: true }]);
    assert.deepEqual(errors, []);
    window.close();
});

test('manager.js：全局挂载入口和挂载内容都可使用目录密码控制', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    const calls = [];
    const responses = {
        'GET /api/folder/enc-root': { data: {
            contents: { folders: [
                { id: 40, name: 'Team', type: 'folder', encrypted_id: 'enc-team', mount_source_id: 'dav-main', mount_path: '/' }
            ], files: [] },
            path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }],
            mount: null
        } },
        'GET /api/folder/enc-team': { data: {
            contents: {
                folders: [{ id: 41, name: 'docs', type: 'folder', encrypted_id: 'enc-docs', mount_path: '/docs' }],
                files: [{
                    message_id: 'shared-file', name: 'shared.txt', fileName: 'shared.txt', type: 'file',
                    size: 12, date: 1700000000000, mimetype: 'text/plain', starred: 0, tags: null
                }]
            },
            path: [
                { id: 1, name: '/', encrypted_id: 'enc-root' },
                { id: 40, name: 'Team', encrypted_id: 'enc-team' }
            ],
            mount: { rootFolderId: 40 }
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 2, username: 'alice', isAdmin: false, permissions: { storageRead: true, write: true, rename: true, move: true, delete: true, share: true, storageManage: false } } },
        'GET /api/tags': { data: { tags: [] } },
        'POST /api/share/create': { data: { success: true, token: 'share-token', link: '/share/view/file/share-token' } }
    };
    stubAxios(window, responses, calls);
    window.confirm = () => true;
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(20);

    const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const contextMenu = (el) => el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const gridItems = () => [...document.querySelectorAll('#itemGrid .grid-item')];

    assert.equal(gridItems().length, 1);
    click(gridItems()[0]);
    contextMenu(gridItems()[0]);
    await tick(80);
    assert.equal(document.getElementById('openBtn').style.display, 'flex');
    for (const id of ['renameBtn', 'moveBtn', 'deleteBtn']) {
        assert.equal(document.getElementById(id).style.display, 'none', `${id} must not mutate the global mount entry`);
    }
    assert.equal(document.getElementById('shareBtn').style.display, 'flex', 'global mount entries may retain public sharing');
    assert.equal(document.getElementById('lockBtn').style.display, 'flex', '挂载根目录也应显示目录密码控制');

    click(document.getElementById('openBtn'));
    await tick(30);
    assert.equal(gridItems().length, 2, 'opening a global alias should show its remote folders and files');
    const fileCard = gridItems().find(item => item.dataset.id === 'file:shared-file');
    assert.ok(fileCard);
    click(fileCard);
    contextMenu(fileCard);
    await tick(80);
    for (const id of ['renameBtn', 'moveBtn', 'deleteBtn', 'shareBtn']) {
        assert.equal(document.getElementById(id).style.display, 'flex', `mounted file content should expose ${id}`);
    }
    click(document.getElementById('shareBtn'));
    assert.equal(document.getElementById('shareModal').style.display, 'block');
    click(document.getElementById('confirmShareBtn'));
    await tick(20);
    const shareCall = calls.find(call => call[0] === 'POST' && call[1] === '/api/share/create');
    assert.equal(shareCall[2].itemId, 'shared-file');
    assert.equal(shareCall[2].itemType, 'file');
    assert.match(document.getElementById('shareLinkContainer').textContent, /\/share\/view\/file\/share-token$/);

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const folderCard = gridItems().find(item => item.dataset.id === 'folder:41');
    assert.ok(folderCard);
    click(folderCard);
    contextMenu(folderCard);
    await tick(80);
    assert.equal(document.getElementById('lockBtn').style.display, 'flex', '挂载内容中的文件夹也应显示目录密码控制');
    assert.equal(document.getElementById('renameBtn').style.display, 'flex');
    assert.equal(document.getElementById('deleteBtn').style.display, 'flex');
    assert.deepEqual(errors, [], 'global mount interactions should not produce script errors');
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
        'GET /api/storage/usage': { data: { used: 0, max: 10240 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: false, permissions: { storageRead: true, write: true, rename: true, move: true, delete: true, share: true, storageManage: false } } },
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
test('manager.js：按细分权限隐藏无权操作，并为存储管理者显示后台入口', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    const calls = [];
    stubAxios(window, {
        'GET /api/folder/root': { data: {
            contents: {
                folders: [{ id: 2, name: 'docs', encrypted_id: 'enc-docs', type: 'folder' }],
                files: [{ message_id: 'f1', name: 'a.txt', fileName: 'a.txt', type: 'file', size: 1, mimetype: 'text/plain' }]
            },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 2, username: 'operator', isAdmin: false, permissions: {
            storageRead: true, storageManage: true, write: false, rename: false, move: false,
            delete: false, share: false
        } } }
    }, calls);
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);

    const item = document.querySelector('#itemGrid .grid-item[data-id="file:f1"]');
    item.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick(60);
    for (const id of ['editBtn', 'shareBtn', 'moveBtn', 'renameBtn', 'batchRenameBtn', 'starBtn', 'tagsBtn', 'lockBtn', 'deleteBtn']) {
        assert.equal(document.getElementById(id).style.display, 'none', `${id} must be hidden without its permission`);
    }
    for (const id of ['previewBtn', 'downloadBtn', 'versionsBtn']) {
        assert.equal(document.getElementById(id).style.display, 'flex', `${id} remains available with storageRead`);
    }
    assert.equal(document.getElementById('openBtn').style.display, 'none', 'files do not expose the folder-open action');
    assert.equal(document.getElementById('showUploadModalBtn').style.display, 'none');
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelector('.main-content').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    assert.equal(document.getElementById('ctxCreateFolderBtn').style.display, 'none');
    assert.equal(document.getElementById('ctxCreateFileBtn').style.display, 'none');
    assert.equal(document.getElementById('adminBtn').style.display, '', 'storageManage users can find the storage management page');
    assert.deepEqual(errors, []);

    const writeOnly = boot('manager.html', { url: 'http://localhost/view/root' });
    stubAxios(writeOnly.window, {
        'GET /api/folder/root': { data: {
            contents: { folders: [], files: [] },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 3, username: 'dropbox', isAdmin: false, permissions: {
            storageRead: false, storageManage: false, write: true, rename: false, move: false,
            delete: false, share: true
        } } }
    }, []);
    await tick(100);
    writeOnly.window.eval(readPublic('manager.js'));
    writeOnly.document.dispatchEvent(new writeOnly.window.Event('DOMContentLoaded'));
    await tick(30);
    assert.equal(writeOnly.document.getElementById('showUploadModalBtn').style.display, '');
    assert.equal(writeOnly.document.getElementById('starredViewBtn').style.display, 'none');
    assert.equal(writeOnly.document.getElementById('trashBtn').style.display, 'none');
    assert.equal(writeOnly.document.getElementById('shareMgrBtn').style.display, 'none');
    assert.equal(writeOnly.document.querySelector('.search-box').style.display, 'none');
});

test('manager.js：移动和还原冲突在没有 delete 权限时不提供覆盖或合并', async () => {
    const runConflict = async ({ folderConflict }) => {
        const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
        const calls = [];
        const sourceFile = { message_id: 'f1', name: 'source.txt', fileName: 'source.txt', type: 'file', size: 1, mimetype: 'text/plain' };
        const sourceFolder = { id: 2, name: 'source-folder', encrypted_id: 'source', type: 'folder' };
        const destination = { id: 3, name: 'Destination', encrypted_id: 'dest', type: 'folder' };
        stubAxios(window, {
            'GET /api/folder/root': { data: {
                contents: { folders: folderConflict ? [sourceFolder, destination] : [destination], files: folderConflict ? [] : [sourceFile] },
                path: [{ id: 1, name: '/', encrypted_id: 'root' }]
            } },
            'GET /api/folder/dest': { data: { contents: folderConflict
                ? { folders: [{ id: 4, name: 'source-folder', encrypted_id: 'dest-source', type: 'folder' }], files: [] }
                : { folders: [], files: [{ message_id: 'f2', name: 'source.txt', fileName: 'source.txt', type: 'file', size: 1 }] },
                path: [{ id: 1, name: '/', encrypted_id: 'root' }, destination]
            } },
            'GET /api/folders': { data: [
                { id: 1, parent_id: null, name: '/', encrypted_id: 'root' },
                { id: 2, parent_id: 1, name: 'source-folder', encrypted_id: 'source' },
                { id: 3, parent_id: 1, name: 'Destination', encrypted_id: 'dest' }
            ] },
            'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
            'GET /api/user/me': { data: { isAdmin: false, permissions: {
                storageRead: true, write: true, rename: true, move: true, delete: false, share: false
            } } }
        }, calls);
        window.alert = message => calls.push(['ALERT', String(message)]);
        await tick(100);
        window.eval(readPublic('manager.js'));
        document.dispatchEvent(new window.Event('DOMContentLoaded'));
        await tick(30);

        const sourceId = folderConflict ? 'folder:2' : 'file:f1';
        const sourceCard = document.querySelector(`#itemGrid .grid-item[data-id="${sourceId}"]`);
        sourceCard.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await tick(60);
        document.getElementById('moveBtn').click();
        await tick(20);
        const destinationNode = [...document.querySelectorAll('#folderTree .folder-item')]
            .find(node => node.textContent.includes('Destination'));
        destinationNode.click();
        document.getElementById('confirmMoveBtn').click();
        await tick(50);

        assert.equal(document.getElementById('conflictModal').style.display, 'block');
        assert.equal(document.getElementById('conflictOverwriteBtn').style.display, 'none');
        assert.equal(document.getElementById('conflictMergeBtn')?.style.display || 'none', 'none');
        document.getElementById('conflictCancelBtn').click();
        await tick(30);
        assert.deepEqual(errors, []);
    };

    await runConflict({ folderConflict: false });
    await runConflict({ folderConflict: true });

    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    const calls = [];
    stubAxios(window, {
        'GET /api/folder/root': { data: {
            contents: { folders: [], files: [] },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/trash': { data: { folders: [], files: [{
            message_id: 'trashed-file', name: 'source.txt', fileName: 'source.txt', type: 'file', size: 1,
            deleted_at: 1700000000000
        }] } },
        'POST /api/trash/check': { data: { conflicts: ['source.txt'] } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { isAdmin: false, permissions: {
            storageRead: true, write: true, delete: false, share: false
        } } }
    }, calls);
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);
    document.getElementById('trashBtn').click();
    await tick(30);
    document.querySelector('#itemGrid .grid-item[data-id="file:trashed-file"]')
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    document.getElementById('restoreBtn').click();
    await tick(40);
    assert.equal(document.getElementById('conflictModal').style.display, 'block');
    assert.equal(document.getElementById('conflictOverwriteBtn').style.display, 'none',
        '还原时覆盖现存项目需要 delete 权限');
    document.getElementById('conflictCancelBtn').click();
    await tick(20);
    assert.ok(calls.some(call => call[0] === 'POST' && call[1] === '/api/trash/check'));
    assert.deepEqual(errors, []);
});

test('manager.js：右键菜单按实际尺寸限制在视口内', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    const calls = [];
    stubAxios(window, {
        'GET /api/folder/root': { data: {
            contents: { folders: [], files: [{
                message_id: 'edge-file', name: 'edge.txt', fileName: 'edge.txt', type: 'file', size: 1,
                date: 1, mimetype: 'text/plain'
            }] },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: true } },
        'GET /api/items/starred': { data: { folders: [], files: [] } },
        'GET /api/items/recent': { data: { folders: [], files: [] } },
        'GET /api/tags': { data: { tags: [] } }
    }, calls);
    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    const menu = document.getElementById('contextMenu');
    menu.getBoundingClientRect = () => ({ width: 210, height: 500, top: 0, right: 210, bottom: 500, left: 0 });
    document.querySelector('#itemGrid .grid-item').dispatchEvent(new window.MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 300, clientY: 580
    }));

    assert.equal(menu.style.display, 'flex');
    assert.equal(menu.style.left, '100px', '菜单宽度应参与右侧边界计算');
    assert.equal(menu.style.top, '90px', '菜单实际高度应参与底部边界计算');
    const menuCss = readPublic('manager.css').match(/\.context-menu\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(menuCss, /max-height:\s*calc\(100vh\s*-\s*20px\)/,
        '菜单高度应限制在视口内');
    assert.match(menuCss, /overflow-y:\s*auto/, '视口较小时菜单内容应可滚动');
    assert.deepEqual(errors, []);
});

test('manager.js：打包下载使用 STORE（只打一层包），不再 DEFLATE', async () => {
    const managerSource = readPublic('manager.js');
    assert.match(managerSource, /compression:\s*['"]STORE['"]/, 'manager.js 的 JSZip 应使用 STORE');
    assert.ok(!/compression:\s*['"]DEFLATE['"]/.test(managerSource), 'manager.js 不应再出现 DEFLATE');

    assert.throws(() => readPublic('file-operations.js'),
        /ENOENT/, '未接线的分叉模块 file-operations.js 应已删除');
});

async function waitForCondition(predicate, message, timeoutMs = 1500) {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt >= timeoutMs) throw new Error(message);
        await tick(10);
    }
}

async function bootZipDownloadFixture({ ZipClass, proxyRoutes }) {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    const calls = [];
    const alerts = [];
    const saved = [];
    const files = [
        { message_id: 'f1', name: 'first.txt', fileName: 'first.txt', type: 'file', size: 4, mimetype: 'text/plain' },
        { message_id: 'f2', name: 'second.txt', fileName: 'second.txt', type: 'file', size: 5, mimetype: 'text/plain' }
    ];
    const routes = {
        'GET /api/folder/root': { data: {
            contents: { folders: [], files },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: true } },
        ...proxyRoutes
    };
    stubAxios(window, routes, calls);
    window.JSZip = ZipClass;
    window.confirm = () => true;
    window.alert = (message) => alerts.push(message);
    window.saveAs = (...args) => saved.push(args);

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);

    const items = [...document.querySelectorAll('#itemGrid .grid-item')];
    assert.equal(items.length, 2);
    items[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    items[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));

    return { window, document, errors, calls, alerts, saved };
}

test('manager.js：打包下载取消会中止当前请求且不再请求或保存 ZIP', async () => {
    let requestConfig = null;
    let zipGenerationStarted = false;
    let zipFiles = 0;
    class FakeZip {
        file() { zipFiles++; }
        generateInternalStream() { zipGenerationStarted = true; throw new Error('should not generate'); }
    }
    const { window, document, errors, calls, alerts, saved } = await bootZipDownloadFixture({
        ZipClass: FakeZip,
        proxyRoutes: {
            'GET /download/proxy/f1': (_url, config) => new Promise((resolve, reject) => {
                requestConfig = config;
                config.signal.addEventListener('abort', () => {
                    reject(Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' }));
                }, { once: true });
            }),
            'GET /download/proxy/f2': { data: new Blob(['second']) }
        }
    });

    const taskBar = document.getElementById('taskStatusBar');
    const cancelButton = document.getElementById('taskCancelBtn');
    assert.equal(taskBar.classList.contains('cancelable'), false, '未打包下载时取消按钮不应显示');
    document.getElementById('downloadBtn').click();
    await waitForCondition(() => requestConfig, '第一个文件下载请求没有启动');
    assert.equal(taskBar.classList.contains('cancelable'), true, '打包期间应显示取消按钮');
    cancelButton.click();
    await tick(30);

    assert.equal(requestConfig.signal.aborted, true, '取消操作应中止当前 Axios 请求');
    assert.deepEqual(calls.filter(call => call[0] === 'GET' && call[1].startsWith('/download/proxy/'))
        .map(call => call[1]), ['/download/proxy/f1'], '取消后不得再发起后续文件请求');
    assert.equal(zipFiles, 0, '取消的响应不得写入压缩包');
    assert.equal(zipGenerationStarted, false, '取消后不得进入 ZIP 生成阶段');
    assert.equal(saved.length, 0, '取消后不得保存 ZIP');
    assert.equal(alerts.length, 0, '主动取消不应弹出失败告警');
    assert.equal(taskBar.classList.contains('cancelable'), false, '取消后按钮应隐藏');
    assert.deepEqual(errors, []);
});

test('manager.js：ZIP 组装期间取消会停止生成且不保存未完成压缩包', async () => {
    let generationStarted = false;
    let generationCancelled = false;
    let rejectGeneration;
    let generationTimer;
    const zipFiles = [];
    class FakeZip {
        file(path) { zipFiles.push(path); }
        generateInternalStream() {
            const worker = {
                isFinished: false,
                error(error) {
                    if (worker.isFinished) return;
                    worker.isFinished = true;
                    generationCancelled = true;
                    if (generationTimer) window.clearTimeout(generationTimer);
                    rejectGeneration(error);
                }
            };
            return {
                _worker: worker,
                accumulate(onUpdate) {
                    generationStarted = true;
                    return new Promise((resolve, reject) => {
                        rejectGeneration = reject;
                        generationTimer = window.setTimeout(() => {
                            if (worker.isFinished) return;
                            onUpdate({ percent: 100 });
                            worker.isFinished = true;
                            resolve(new window.Blob(['complete zip']));
                        }, 250);
                    });
                }
            };
        }
    }

    const { window, document, errors, calls, alerts, saved } = await bootZipDownloadFixture({
        ZipClass: FakeZip,
        proxyRoutes: {
            'GET /download/proxy/f1': { data: new Blob(['first']) },
            'GET /download/proxy/f2': { data: new Blob(['second']) }
        }
    });
    document.getElementById('downloadBtn').click();
    await waitForCondition(() => generationStarted, 'ZIP 生成阶段没有启动');
    const taskBar = document.getElementById('taskStatusBar');
    assert.equal(taskBar.classList.contains('cancelable'), true, 'ZIP 生成阶段仍应允许取消');
    document.getElementById('taskCancelBtn').click();
    await tick(30);

    assert.equal(generationCancelled, true, '取消按钮应中止 JSZip 流');
    assert.deepEqual(calls.filter(call => call[0] === 'GET' && call[1].startsWith('/download/proxy/'))
        .map(call => call[1]), ['/download/proxy/f1', '/download/proxy/f2']);
    assert.deepEqual(zipFiles, ['first.txt', 'second.txt']);
    assert.equal(saved.length, 0, '部分生成的 ZIP 不得保存');
    assert.equal(alerts.length, 0, '主动取消不应弹出失败告警');
    assert.equal(taskBar.classList.contains('cancelable'), false);
    assert.deepEqual(errors, []);
});

test('vendored JSZip：取消内部生成流会拒绝并清理未完成的 ZIP', async () => {
    const { window } = boot('manager.html');
    // jsdom 没有浏览器原生 setImmediate；JSZip 的 worker 用它调度生成步骤。
    window.setImmediate = globalThis.setImmediate;
    window.clearImmediate = globalThis.clearImmediate;
    window.eval(readPublic('vendor/jszip.min.js'));

    const zip = new window.JSZip();
    zip.file('large.txt', 'x'.repeat(4 * 1024 * 1024));
    const stream = zip.generateInternalStream({ type: 'blob', compression: 'STORE' });
    const generation = stream.accumulate(() => {});
    const worker = stream._worker;
    worker.error(new Error('test cancellation'));
    if (typeof worker.resume === 'function') worker.resume();

    await assert.rejects(generation, /test cancellation/);
    window.close();
});

test('manager.js：移动目录加载错误按文本转义', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/root' });
    const payload = '<img src=x onerror=window.__folderTreeXss=1>';
    stubAxios(window, {
        'GET /api/folder/root': { data: {
            contents: { folders: [], files: [{ message_id: 'f1', name: 'source.txt', fileName: 'source.txt', type: 'file', size: 1 }] },
            path: [{ id: 1, name: '/', encrypted_id: 'root' }]
        } },
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { isAdmin: false, permissions: { storageRead: true, move: true } } },
        'GET /api/folders': () => { throw new Error(payload); }
    }, []);

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);

    const source = document.querySelector('#itemGrid .grid-item[data-id="file:f1"]');
    source.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    document.getElementById('moveBtn').click();
    await tick(30);

    const tree = document.getElementById('folderTree');
    assert.equal(tree.querySelector('img'), null, '错误消息不能创建活动 HTML 元素');
    assert.match(tree.textContent, /<img src=x onerror=window\.__folderTreeXss=1>/);
    assert.equal(window.__folderTreeXss, undefined);
    assert.deepEqual(errors, []);
});
