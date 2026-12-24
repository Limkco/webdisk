// 前端冒烟测试：公开分享页、分享管理页、管理后台、在线编辑器、注册页
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, readPublic, stubAxios, tick } from './helpers.mjs';

const click = (window, el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const submit = (window, el) => el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

test('share.js：密码解锁 → 单文件视图（文本预览必须转义）', async () => {
    const { window, document, errors } = boot('share.html', { url: 'http://localhost/share/view/file/tok123' });
    const calls = [];
    let shareResponse = { data: { isLocked: true, isUnlocked: false, name: 'secret.txt', type: 'file' } };
    stubAxios(window, {
        'GET /api/public/share/tok123': () => shareResponse,
        'POST /api/public/share/tok123/auth': { data: { success: true } },
        'GET /share/preview/tok123': { data: 'hello <b>world</b>' }
    }, calls);

    await tick(100);
    window.eval(readPublic('share.js'));
    await tick(30);

    assert.ok(document.getElementById('unlockForm'), '锁定时应显示密码表单');
    document.getElementById('sharePassword').value = 'pw';
    submit(window, document.getElementById('unlockForm'));

    shareResponse = { data: {
        type: 'file', name: 'note.txt', size: 2048, date: 1700000000000, mimetype: 'text/plain',
        downloadUrl: '/share/download/tok123', previewUrl: '/share/preview/tok123',
        viewCount: 3, downloadCount: 1, maxDownloads: 5, remaining: 4, expiresAt: null
    } };
    await tick(30);

    assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/public/share/tok123/auth' && c[2].password === 'pw'));
    const card = document.querySelector('.share-card');
    assert.match(card.textContent, /note\.txt/);
    assert.match(card.textContent, /访问 3 次 · 已下载 1 次 \/ 上限 5 次/);
    assert.match(card.textContent, /永久有效/);
    assert.equal(card.querySelector('a.download-btn').getAttribute('href'), '/share/download/tok123');
    assert.match(document.getElementById('previewBox').innerHTML, /hello &lt;b&gt;world&lt;\/b&gt;/);
    assert.deepEqual(errors, []);
});

test('share.js：文件夹浏览、面包屑、预览弹窗', async () => {
    const { window, document, errors } = boot('share.html', { url: 'http://localhost/share/view/folder/tokF' });
    const calls = [];
    stubAxios(window, {
        'GET /api/public/share/tokF': (url) => {
            const id = Number(new URL(url, 'http://x').searchParams.get('folder')) || 10;
            return { data: {
                type: 'folder', name: 'root-share', folderId: id,
                path: id === 10 ? [{ id: 10, name: 'root-share' }] : [{ id: 10, name: 'root-share' }, { id, name: 'sub' }],
                folders: id === 11 ? [] : [{ id: 11, name: 'sub', type: 'folder' }],
                files: [{ id: 'f1', name: 'a.png', fileName: 'a.png', mimetype: 'image/png', size: 100, date: 1, type: 'file' }],
                zipUrl: `/share/download-folder/tokF?folder=${id}`,
                viewCount: 1, downloadCount: 0, maxDownloads: null, remaining: null, expiresAt: 1800000000000
            } };
        },
        'GET /share/preview/tokF/f1': { data: 'x' }
    }, calls);

    await tick(100);
    window.eval(readPublic('share.js'));
    await tick(30);

    assert.equal(document.querySelectorAll('.item-card').length, 2, '1 个子目录 + 1 个文件');
    assert.match(document.querySelector('.breadcrumb').textContent, /root-share/);
    assert.match(document.querySelector('.header a.download-btn').getAttribute('href'), /download-folder\/tokF\?folder=10/);
    assert.ok(document.querySelector('.item-icon img'), '图片应使用预览地址作为缩略图');

    click(window, document.querySelector('[data-folder="11"]'));
    await tick(30);
    assert.ok(calls.some(c => c[0] === 'GET' && c[1] === '/api/public/share/tokF?folder=11'));
    assert.match(document.querySelector('.breadcrumb').textContent, /root-share\/sub/);
    assert.match(window.location.search, /folder=11/);

    click(window, document.querySelector('[data-file-id="f1"]'));
    await tick(30);
    assert.ok(document.getElementById('previewModal').classList.contains('open'));
    assert.equal(document.getElementById('previewTitle').textContent, 'a.png');
    assert.equal(document.getElementById('previewDownload').getAttribute('href'), '/share/download/tokF/f1');
    assert.deepEqual(errors, []);
});

test('share.js：SVG 分享预览显示为文本而不是活动图像', async () => {
    const { window, document, errors } = boot('share.html', { url: 'http://localhost/share/view/file/tokSvg' });
    stubAxios(window, {
        'GET /api/public/share/tokSvg': { data: {
            type: 'file', name: 'vector.svg', size: 64, mimetype: 'image/svg+xml',
            downloadUrl: '/share/download/tokSvg', previewUrl: '/share/preview/tokSvg',
            viewCount: 0, downloadCount: 0, remaining: null, expiresAt: null
        } },
        'GET /share/preview/tokSvg': { data: '<svg><script>unsafe()</script></svg>' }
    }, []);

    await tick(100);
    window.eval(readPublic('share.js'));
    await tick(30);

    const preview = document.querySelector('.preview-box');
    assert.ok(preview.querySelector('pre'), 'SVG 源码应按文本预览');
    assert.equal(preview.querySelector('img, svg, script'), null, '不应将 SVG 源码插入活动 DOM');
    assert.match(preview.textContent, /<svg>/);
    assert.deepEqual(errors, []);
});

test('share.js：失效链接给出明确提示', async () => {
    const { window, document, errors } = boot('share.html', { url: 'http://localhost/share/view/file/gone' });
    stubAxios(window, {
        'GET /api/public/share/gone': () => {
            const e = new Error('404');
            e.response = { status: 404, data: { message: '分享不存在或已过期' } };
            throw e;
        }
    }, []);

    await tick(100);
    window.eval(readPublic('share.js'));
    await tick(30);

    assert.match(document.getElementById('app').textContent, /分享不存在或已过期/);
    assert.deepEqual(errors, []);
});

test('shares.js：链接列表、二维码、按 token 撤销', async () => {
    const { window, document, errors } = boot('shares.html');
    const calls = [];
    stubAxios(window, {
        'GET /api/shares': { data: [
            { token: 't1', itemType: 'file', itemId: 'f1', name: 'a.txt', hasPassword: true, expiresAt: 1800000000000, maxDownloads: 5, downloadCount: 2, viewCount: 9, createdAt: 1700000000000, expired: false, link: '/share/view/file/t1' },
            { token: 't2', itemType: 'folder', itemId: '3', name: 'docs', hasPassword: false, expiresAt: null, maxDownloads: null, downloadCount: 0, viewCount: 0, createdAt: 1700000001000, expired: false, link: '/share/view/folder/t2' }
        ] },
        'POST /api/share/cancel': { data: { success: true, removed: 1 } }
    }, calls);

    await tick(100);
    window.eval(readPublic('shares.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(30);

    assert.equal(document.querySelectorAll('#sharesTableBody tr').length, 2);
    assert.match(document.querySelector('#sharesTableBody').textContent, /2 \/ 5/);
    assert.match(document.querySelector('#sharesTableBody').textContent, /已设置/);
    assert.equal(document.querySelector('.link-input').value, 'http://localhost/share/view/file/t1');

    click(window, document.querySelector('.qr-btn'));
    assert.ok(document.getElementById('qrModal').classList.contains('open'));
    assert.equal(document.getElementById('qrBox').innerHTML, '<svg id="qr"></svg>');
    click(window, document.getElementById('closeQrBtn'));
    assert.ok(!document.getElementById('qrModal').classList.contains('open'));

    click(window, document.querySelector('.cancel-share-btn'));
    await tick(30);
    assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/share/cancel' && c[2].token === 't1'));
    assert.deepEqual(errors, []);
});

test('admin.html：连接测试 / 存储对账 / 邀请码 / 用量 / 审计 / 强制下线', async () => {
    const { window, document, inline, errors } = boot('admin.html');
    const calls = [];
    const confirmationMessages = [];
    window.confirm = (message) => { confirmationMessages.push(String(message)); return true; };
    window.prompt = () => '团队资料';
    let currentUserId = 1;
    let bobIsAdmin = false;
    let bobIsDisabled = false;
    const fetchCalls = [];
    window.TextDecoder = TextDecoder;
    window.fetch = async (url, options = {}) => {
        fetchCalls.push([url, options]);
        let delivered = false;
        const bytes = new TextEncoder().encode('扫描完成\n');
        return {
            ok: true,
            body: { getReader: () => ({
                async read() {
                    if (delivered) return { done: true };
                    delivered = true;
                    return { done: false, value: bytes };
                }
            }) }
        };
    };
    const bobPermissions = {
        viewHidden: true, passwordBypass: true, write: true, rename: true, move: true,
        copy: true, delete: true, storageRead: true, storageManage: false, share: true
    };
    stubAxios(window, {
        'GET /api/user/me': { data: { id: 1, username: 'admin', isAdmin: true, permissions: { storageRead: true, storageManage: true } } },
        'GET /api/admin/storage-mode': { data: { mode: 'webdav', available: ['s3', 'webdav', 'telegram', 'r2'], r2Bound: false, presignSupported: false } },
        'GET /api/admin/s3': { data: { s3: { endpoint: 'https://s3.example.com', region: 'auto', bucketName: 'b', accessKeyId: 'AK', hasSecretAccessKey: true } } },
        'GET /api/admin/webdav': { data: [{ endpoint: 'https://dav.example.com', username: 'u', hasPassword: true }] },
        'GET /api/admin/telegram': { data: { chatId: '-100', hasBotToken: true } },
        'GET /api/admin/users-with-quota': () => ({ data: { currentUserId, users: [
            { id: 1, username: 'admin', is_admin: 1, used_storage_bytes: 100, max_storage_bytes: 1000 },
            { id: 2, username: 'bob', is_admin: bobIsAdmin ? 1 : 0, is_disabled: bobIsDisabled, permissions: { ...bobPermissions }, used_storage_bytes: 50, max_storage_bytes: 0 }
        ] } }),
        'POST /api/admin/user-permissions': (_url) => {
            const body = calls.at(-1)[2];
            Object.assign(bobPermissions, body.permissions);
            bobIsDisabled = body.isDisabled;
            return { data: { success: true } };
        },
        'POST /api/admin/promote-user': () => { bobIsAdmin = true; return { data: { success: true, isAdmin: true } }; },
        'GET /api/admin/mount-browser': { data: { mounts: [
            { userId: 1, folderId: 20, ownerName: 'admin', name: 'Team', remotePath: '/', sourceName: 'Team DAV', sourceType: 'webdav', isSharedAlias: false }
        ] } },
        'GET /api/admin/mount-browser/1/20': { data: {
            owner: { id: 1, username: 'admin' },
            mount: { rootFolderId: 20, sourceName: 'Team DAV', sourceType: 'webdav', remotePath: '/' },
            path: [{ id: 1, name: '/' }, { id: 20, name: 'Team' }],
            contents: { folders: [{ id: 21, name: 'docs', type: 'folder' }], files: [{ name: 'root.txt', size: 4, date: 1700000000000, mimetype: 'text/plain' }] }
        } },
        'GET /api/admin/mount-browser/1/21': { data: {
            owner: { id: 1, username: 'admin' },
            mount: { rootFolderId: 20, sourceName: 'Team DAV', sourceType: 'webdav', remotePath: '/docs' },
            path: [{ id: 1, name: '/' }, { id: 20, name: 'Team' }, { id: 21, name: 'docs' }],
            contents: { folders: [], files: [{ name: 'nested.txt', size: 9, date: 1700000001000, mimetype: 'text/plain' }] }
        } },
        'GET /api/admin/invites': { data: { invites: [{ code: 'ABCD-EFGH-JKLM', maxUses: 3, usedCount: 1, expiresAt: 1800000000000, createdAt: 1, createdBy: 'admin', expired: false, exhausted: false }] } },
        'POST /api/admin/storages': { data: { success: true, id: 'src-b' } },
        'POST /api/admin/storages/update': { data: { success: true } },
        'DELETE /api/admin/storages/src-a': { data: { success: true, removedMounts: [], unmountedMounts: [], purged: { files: 3, versions: 2 } } },
        'POST /api/admin/mount/rename': { data: { success: true, folderId: 20, name: '团队资料', aliasesRenamed: 3 } },
        'POST /api/admin/storage-test': { data: { success: true, message: 'S3 连接成功（存储桶: b）', latencyMs: 9 } },
        'GET /api/admin/file-save-operations': { data: { success: true, operations: [{
            operationId: '33333333-3333-4333-8333-333333333333', userId: 2, username: 'bob',
            messageId: 'file-uncertain', fileName: 'uncertain.txt', storageId: 'src-b', storageType: 'telegram',
            state: 'uncertain', size: 12, leaseUntil: 0, lastError: 'Telegram response was lost',
            createdAt: 1700000000000, updatedAt: 1700000001000, canAcknowledge: true
        }] } },
        'POST /api/admin/file-save-operations/33333333-3333-4333-8333-333333333333/acknowledge': {
            data: { success: true, state: 'resolved_uncertain' }
        },
        'GET /api/admin/storages': { data: {
            defaultStorageId: 'src-a',
            storages: [
                { id: 'src-a', name: '源A', type: 'webdav', enabled: true, hasSecret: true, quotaBytes: 1000, usage: { bytes: 900, files: 3, percent: 90 }, contents: { files: 3, folders: 1, mounts: 1, versions: 2 }, mounts: [{ id: 20, name: 'Team', path: '/', ownerName: 'admin', ownedByCurrentUser: true }] },
                { id: 'src-b', name: '源B', type: 's3', enabled: true, hasSecret: true, quotaBytes: 0, usage: { bytes: 2048, files: 1, percent: null }, contents: { files: 1, folders: 1, mounts: 0, versions: 0 } },
                { id: 'src-disabled', name: '停用源', type: 'r2', enabled: false, hasSecret: true, quotaBytes: 0, usage: { bytes: 0, files: 0, percent: null }, contents: { files: 0, folders: 2, mounts: 2, versions: 0 }, mounts: [
                    { id: 30, name: '旧挂载一', path: '/', ownerName: 'admin', ownedByCurrentUser: true },
                    { id: 31, name: '旧挂载二', path: '/backup', ownerName: 'peer-admin', ownedByCurrentUser: false }
                ] }
            ],
            orphanUsage: [{ id: 'gone', bytes: 4096, files: 2 }]
        } },
        'GET /api/admin/metrics': { data: {
            series: [{ day: '2026-12-02', upload: 1, uploadBytes: 10, download: 2, downloadBytes: 20, shareDownload: 0 }],
            users: [{ id: 1, username: 'admin', isAdmin: true, usedBytes: 100, maxBytes: 1000 }]
        } },
        'GET /api/admin/audit': { data: { logs: [{ id: 1, username: 'admin', action: 'login', target: null, detail: null, ip: '1.1.1.1', created_at: 1700000000000 }] } },
        'POST /api/admin/storage-test': { data: { success: true, message: 'WebDAV 连接成功', latencyMs: 12 } },
        'POST /api/admin/reconcile': { data: { success: true, report: { storageId: 'src-a', storageType: 'webdav', checked: 3, truncated: false, missing: [{ messageId: 'lost-id', fileName: 'lost.txt', fileId: '2/1/lost.txt', error: null }], orphans: [{ fileId: '2/1/x.bin', size: 10 }], orphanScan: 'ok' }, removedOrphans: 0 } },
        'POST /api/admin/reconcile/action': { data: { success: true, action: 'deleteOrphans', removedOrphans: 1, removedMissing: 0, skippedMissing: 0 } },
        'POST /api/admin/invites': { data: { success: true, invite: { code: 'NEW1-NEW2-NEW3', maxUses: 2, expiresAt: 1 } } },
        'POST /api/admin/revoke-sessions': { data: { success: true } },
        'POST /api/admin/set-quota': { data: { success: true } }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(50);

    const defaultAdminItem = document.querySelector('#userList .user-list-item');
    assert.match(defaultAdminItem.textContent, /默认管理员（不可删除）/);
    assert.equal(defaultAdminItem.querySelector('.danger-btn'), null, '默认管理员不能显示删除按钮');
    assert.ok(defaultAdminItem.querySelector('.warning-btn'), '默认管理员可以在自己的管理会话中修改密码');
    let bobItem = [...document.querySelectorAll('#userList .user-list-item')].find(item => item.textContent.includes('bob'));
    assert.ok(bobItem.querySelector('.primary-btn'), '普通用户应有“设为管理员”操作');
    const permissionsButton = [...bobItem.querySelectorAll('button')].find(button => button.textContent.includes('权限'));
    assert.ok(permissionsButton, '普通用户应有权限设置入口');
    click(window, permissionsButton);
    const permissionModal = document.getElementById('userPermissionModal');
    assert.ok(permissionModal.classList.contains('open'));
    assert.match(document.getElementById('userPermissionPath').textContent, /路径：\/.*全局生效/);
    const permissionInputs = [...permissionModal.querySelectorAll('[data-user-permission]')];
    assert.equal(permissionInputs.length, 10, '仅展示当前已实现且可校验的权限项');
    assert.match(permissionModal.querySelector('[data-user-permission="write"]').parentElement.textContent, /从回收站还原项目/);
    assert.match(permissionModal.querySelector('[data-user-permission="delete"]').parentElement.textContent, /覆盖已有项目/);
    assert.match(permissionModal.querySelector('[data-user-permission="share"]').parentElement.textContent, /存储源读取/);
    assert.ok(permissionInputs.filter(input => input.dataset.userPermission !== 'storageManage').every(input => input.checked),
        '未配置的旧用户权限默认开放（读取默认开启）');
    assert.equal(permissionModal.querySelector('[data-user-permission="storageManage"]').checked, false,
        '存储源管理默认关闭，避免普通用户意外修改全局存储配置');
    permissionModal.querySelector('[data-user-permission="write"]').checked = false;
    permissionModal.querySelector('[data-user-permission="storageRead"]').checked = false;
    document.getElementById('userPermissionDisabled').checked = true;
    click(window, document.getElementById('saveUserPermissionsBtn'));
    await tick(30);
    const permissionCall = calls.find(call => call[0] === 'POST' && call[1] === '/api/admin/user-permissions');
    assert.equal(permissionCall[2].userId, '2');
    assert.equal(permissionCall[2].permissions.write, false);
    assert.equal(permissionCall[2].permissions.storageRead, false);
    assert.equal(permissionCall[2].permissions.delete, true);
    assert.equal(permissionCall[2].isDisabled, true);
    assert.ok(!permissionModal.classList.contains('open'), '保存后应关闭权限窗口');
    bobItem = [...document.querySelectorAll('#userList .user-list-item')].find(item => item.textContent.includes('bob'));
    assert.match(bobItem.textContent, /已停用/);

    bobItem.querySelector('.primary-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);
    assert.ok(calls.some(call => call[0] === 'POST' && call[1] === '/api/admin/promote-user' && call[2].userId === 2));
    bobItem = [...document.querySelectorAll('#userList .user-list-item')].find(item => item.textContent.includes('bob'));
    assert.match(bobItem.textContent, /管理员/);
    assert.equal(bobItem.querySelector('.primary-btn'), null, '提升后不应继续显示重复提升按钮');
    assert.ok(bobItem.querySelector('.danger-btn'), '其他管理员应能删除非默认管理员账号');

    // 以非默认管理员查看时，默认管理员整行及用户选择项均不显示。
    currentUserId = 2;
    document.getElementById('quotaUserSelect').value = '2';
    document.getElementById('quotaValue').value = '1';
    click(window, document.querySelector('[data-action="setQuota"]'));
    await tick(30);
    const userItemsForSecondary = [...document.querySelectorAll('#userList .user-list-item')];
    assert.equal(userItemsForSecondary.length, 1, '非默认管理员用户列表应完全隐藏默认管理员行');
    assert.doesNotMatch(document.getElementById('userList').textContent, /默认管理员|admin/);
    assert.ok(![...document.getElementById('quotaUserSelect').options].some(option => option.value === '1'),
        '配额用户选择框不应显示默认管理员');
    assert.ok(![...document.getElementById('scanUserSelect').options].some(option => option.value === '1'),
        '扫描用户选择框不应显示默认管理员');
    bobItem = userItemsForSecondary.find(item => item.textContent.includes('bob'));
    assert.ok(bobItem);
    assert.equal(bobItem.querySelector('.danger-btn'), null, '管理员不能删除当前登录账号');

    document.querySelector('[data-action="loadAdminMounts"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);
    const adminMountSelect = document.getElementById('adminMountBrowserSelect');
    assert.equal(adminMountSelect.options.length, 2);
    assert.match(adminMountSelect.options[1].textContent, /admin \/ Team/);
    adminMountSelect.value = '1:20';
    document.querySelector('[data-action="openSelectedAdminMount"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);
    assert.match(document.getElementById('adminMountBrowserContents').textContent, /root\.txt/);
    const openDocs = document.querySelector('#adminMountBrowserContents [data-action="openAdminMountFolder"][data-arg="1:21"]');
    assert.ok(openDocs);
    openDocs.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);
    assert.match(document.getElementById('adminMountBrowserContents').textContent, /nested\.txt/);
    assert.deepEqual(errors, []);

    // 存储源通过「添加存储源」表单设置挂载；不再显示单独的已有目录挂载工作流。
    assert.equal(document.getElementById('storageModeSelect'), null, '不应再有「存储模式设置」下拉');
    assert.equal(document.getElementById('s3Section'), null, '不应再有独立的 S3 配置区块');
    assert.equal(document.getElementById('webdavSection'), null, '不应再有独立的 WebDAV 配置区块');
    assert.equal(document.getElementById('telegramSection'), null, '不应再有独立的 Telegram 配置区块');
    assert.ok(document.getElementById('multiStorageSection'), '应有存储源区块');
    assert.ok(document.getElementById('newStorageType'), '添加存储源时应能选类型');
    assert.equal(document.querySelector('#newStorageType option[value="local"]').disabled, true,
        'Cloudflare Pages 上应禁用仅 Node 自托管可用的本地源');
    assert.ok(document.getElementById('newStorageMountName'), '添加源时仍可指定挂载目录名称');
    assert.ok(document.getElementById('newStorageMountPath'), '添加源时仍可指定远端路径');
    assert.equal(document.getElementById('newStorageQuota').type, 'number', '容量上限应以数字输入 GB');
    assert.match(document.querySelector('label[for="newStorageQuota"]').textContent, /GB/, '容量单位应明确显示为 GB');
    assert.equal(document.querySelector('.mount-source-row'), null, '不应再有「挂到已有目录（高级）」表单');
    assert.equal(document.getElementById('mountFolderId'), null);
    assert.equal(document.getElementById('mountSourceId'), null);
    assert.equal(document.querySelector('[data-action="mountFolder"]'), null);
    assert.equal(document.querySelector('[data-action="unmountFolder"]'), null);
    assert.equal(calls.some(call => call[0] === 'GET' && call[1] === '/api/admin/mount-folders'), false,
        '页面不再加载已有目录挂载选择器');
    assert.equal(document.querySelectorAll('#userList .user-list-item').length, 1);
    assert.ok(document.querySelector('#userList .user-actions'), 'runtime user buttons should share the responsive action layout');
    assert.ok(document.querySelector('#inviteList .user-actions'), 'invite buttons should share the responsive action layout');
    assert.equal(document.getElementById('reconcileUserSelect').options.length, 1);
    assert.equal(document.getElementById('metricsUserSelect').options.length, 2);
    assert.match(document.getElementById('inviteList').textContent, /ABCD-EFGH-JKLM/);
    assert.equal(document.querySelectorAll('#metricsChart .usage-col').length, 1);
    assert.match(document.getElementById('metricsUsers').textContent, /admin/);
    assert.match(document.querySelector('#auditTable tbody').textContent, /login/);

    // 多存储源：卡片默认收起，点击卡片后显示详细信息与操作按钮。
    const cards = [...document.querySelectorAll('#storageSourceList .storage-source-card')];
    assert.equal(cards.length, 3, '停用源仍保留为卡片，便于管理');
    const rowA = cards.find(card => card.textContent.includes('源A'));
    assert.ok(rowA, '应渲染源A卡片');
    assert.equal(rowA.open, false, '首次加载时卡片详情默认收起');
    const rowASummary = rowA.querySelector('summary');
    assert.ok(rowASummary, '整张卡片的摘要区域应可点击展开');
    click(window, rowASummary);
    await tick();
    assert.equal(rowA.open, true, '点击卡片摘要后展开详细信息和操作');
    assert.ok(cards.filter(card => card !== rowA).every(card => !card.open), '展开一个存储源时，其他卡片仍应收起');
    assert.ok(rowA.querySelector('.storage-card-details [data-storage-edit]'), '展开后显示源操作按钮');
    assert.equal(rowA.querySelector('[data-mount-unmount]'), null,
        '用户选择移除解除入口后，存储源操作区不应再提供不可从管理页恢复的操作');
    assert.equal(document.querySelectorAll('[data-mount-unmount]').length, 0);
    assert.match(rowA.textContent, /900 B \/ 1000 B/, '有上限时显示 已用 / 上限');
    assert.match(rowA.textContent, /90\.0%/, '显示百分比');
    const barA = rowA.querySelector('.storage-card-progress-fill');
    assert.match(barA.getAttribute('style'), /width:90\.0%/);
    assert.match(barA.getAttribute('style'), /#ffc107/, '90% 应为黄色告警');
    const rowDisabled = cards.find(card => card.textContent.includes('停用源'));
    assert.match(rowDisabled.textContent, /旧数据中有 2 个配置挂载根/,
        '检测到旧重复配置时明确提示，不把别名算成额外挂载');
    assert.equal(rowDisabled.querySelector('[data-mount-unmount]'), null,
        '历史重复挂载不会暴露无法从管理页恢复的解除操作');
    assert.equal(rowDisabled.querySelector('[data-mount-rename="31"]'), null,
        '改名仍只由挂载所属管理员执行');
    const rowB = cards.find(card => card.textContent.includes('源B'));
    assert.match(rowB.textContent, /不限容量/, '无上限时显示不限容量');
    assert.equal(rowB.querySelector('.storage-card-progress'), null, '无上限时不显示容量进度条');
    assert.ok(!/NaN|undefined|null/.test(document.getElementById('storageSourceList').textContent), '不能出现 NaN/undefined/null');
    assert.match(document.getElementById('storageOrphanHint').textContent, /已删除的源/, '提示已删除源上的残留占用');
    // 每个源都要能单独「编辑」「测试」——这是多类型共存的关键入口
    assert.equal(document.querySelectorAll('[data-storage-edit]').length, 3);
    assert.equal(document.querySelectorAll('[data-storage-test]').length, 3);
    assert.equal(document.querySelectorAll('[data-storage-verify]').length, 3, '每个源都能单独运行安全保存协议探测');
    assert.equal(document.querySelectorAll('[data-storage-toggle]').length, 3);
    assert.equal(document.querySelectorAll('[data-storage-quota]').length, 0, '上限已并入编辑表单，不再单列按钮');
    assert.match(document.querySelector('#fileSaveOperationsTable tbody').textContent, /uncertain\.txt/);
    assert.match(document.querySelector('#fileSaveOperationsTable tbody').textContent, /33333333-3333-4333-8333-333333333333/);
    assert.match(document.querySelector('#fileSaveOperationsTable tbody').textContent, /不会删除远端消息/);
    const editStyle = window.getComputedStyle(rowA.querySelector('[data-storage-edit]'));
    assert.equal(editStyle.color, 'rgb(55, 65, 81)', '编辑按钮不能白字白底');
    assert.equal(editStyle.backgroundColor, 'rgb(255, 255, 255)', '编辑按钮应有可见的浅色背景');
    const rowABeforeDisable = document.querySelector('#storageSourceList .storage-source-card[data-storage-card="src-a"]');
    const disableButton = rowABeforeDisable.querySelector('[data-storage-toggle]');
    assert.equal(disableButton.textContent, '停用');
    assert.equal(window.getComputedStyle(disableButton).color, 'rgb(138, 90, 0)', '停用按钮应使用可读的深色文字');

    // 操作按钮能用：停用源时提交对应源 id 和 enabled=false。
    disableButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);
    const toggleCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/storages/update' && c[2].id === 'src-a');
    assert.equal(toggleCall[2].enabled, false);
    assert.equal(toggleCall[2].force, true, '有文件、目录或挂载时，二次确认后应提交 force');
    assert.match(confirmationMessages.at(-1), /强制停用只会停用源配置/);
    assert.match(confirmationMessages.at(-1), /重新启用后可恢复/);

    const rowAAfterDisable = document.querySelector('#storageSourceList .storage-source-card[data-storage-card="src-a"]');
    assert.equal(rowAAfterDisable.open, true, '刷新存储源列表后保留已展开的卡片');
    click(window, rowAAfterDisable.querySelector('[data-storage-delete]'));
    await tick(30);
    const deleteCall = calls.find(c => c[0] === 'DELETE' && c[1].startsWith('/api/admin/storages/src-a'));
    assert.equal(deleteCall[1], '/api/admin/storages/src-a?force=true', '有数据时删除请求需显式带 force');
    assert.match(confirmationMessages.at(-1), /强制删除会清理本地索引/);
    assert.match(confirmationMessages.at(-1), /不会删除远端实时文件/);

    const mountRenameButton = document.querySelector('[data-mount-rename="20"]');
    assert.ok(mountRenameButton, '已有挂载目录旁应提供改名入口');
    click(window, mountRenameButton);
    await tick(30);
    const renameCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/mount/rename');
    assert.deepEqual({ ...renameCall[2] }, { folderId: 20, name: '团队资料' });

    // 编辑唯一挂载入口时，表单带出当前目录名；修改后随保存请求提交到后端。
    document.querySelector('[data-storage-edit="src-a"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);
    assert.equal(document.getElementById('newStorageQuota').value, '0.0000009313', '字节配额应转换成 GB 显示');
    const mountNameInput = document.getElementById('newStorageMountName');
    assert.equal(mountNameInput.disabled, false, '唯一挂载入口可在编辑存储源时改名');
    assert.equal(mountNameInput.value, 'Team');
    mountNameInput.value = '从保存表单改名';
    document.getElementById('submitStorageSourceBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);
    const sourceEditCall = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storages' && c[2].id === 'src-a').pop();
    assert.equal(sourceEditCall[2].mountFolderId, 20);
    assert.equal(sourceEditCall[2].mountFolderName, '从保存表单改名', '表单保存必须把挂载目录改名提交给后端');

    // 点「测试」→ 按源 id 测试（不再走全局 mode）
    document.querySelector('[data-storage-test="src-b"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);
    let testCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/storage-test');
    assert.equal(testCall[2].id, 'src-b');

    click(window, document.querySelector('[data-storage-verify="src-b"]'));
    await tick(20);
    const verifyCall = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storage-test').pop();
    assert.deepEqual({ ...verifyCall[2] }, { id: 'src-b', verifySaveProtocol: true });

    click(window, document.querySelector('#fileSaveOperationsTable [data-action="acknowledgeUncertainSaveOperation"]'));
    await tick(20);
    const acknowledgeCall = calls.find(c => c[0] === 'POST'
        && c[1] === '/api/admin/file-save-operations/33333333-3333-4333-8333-333333333333/acknowledge');
    assert.deepEqual({ ...acknowledgeCall[2] }, { confirm: true });
    assert.match(confirmationMessages.at(-1), /不会自动删除任何可能的远端孤立消息/);

    assert.equal(document.getElementById('scanStorageSelect').value, 'src-a', '扫描默认选中默认存储源');
    assert.equal(document.getElementById('reconcileStorageSelect').value, 'src-a', '对账默认选中默认存储源');
    window.scanStorage();
    await tick(20);
    assert.equal(fetchCalls.at(-1)[0], '/api/admin/scan');
    assert.deepEqual(JSON.parse(fetchCalls.at(-1)[1].body), { userId: '2', storageId: 'src-a' });
    assert.match(document.getElementById('scanLog').textContent, /扫描完成/);

    window.runReconcile();
    await tick(20);
    assert.match(document.getElementById('reconcileResult').textContent, /检查了 3 个文件/);
    assert.match(document.getElementById('reconcileResult').textContent, /lost\.txt/);
    assert.match(document.getElementById('reconcileResult').textContent, /清理缺失记录（1）/);
    assert.match(document.getElementById('reconcileResult').textContent, /删除孤儿对象（1）/);
    assert.equal(document.getElementById('reconcileDeleteOrphans'), null, 'orphan deletion is no longer selected before scanning');
    const reconcileCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/reconcile');
    assert.equal(reconcileCall[2].storageId, 'src-a');
    assert.equal('deleteOrphans' in reconcileCall[2], false, 'scanning must be read-only');

    await window.reconcileAction('deleteOrphans');
    const deleteOrphansCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/reconcile/action');
    assert.deepEqual(JSON.parse(JSON.stringify(deleteOrphansCall[2])), {
        userId: '2', storageId: 'src-a', action: 'deleteOrphans', orphans: ['2/1/x.bin']
    });
    await window.reconcileAction('cleanupMissing');
    const cleanupMissingCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/reconcile/action'
        && c[2].action === 'cleanupMissing');
    assert.deepEqual(JSON.parse(JSON.stringify(cleanupMissingCall[2])), {
        userId: '2', storageId: 'src-a', action: 'cleanupMissing',
        missing: [{ messageId: 'lost-id', fileId: '2/1/lost.txt' }]
    });

    window.createInvite();
    await tick(20);
    assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/admin/invites'));

    // 点「编辑」→ 表单加载该源并切成「保存修改」态；保存时带上 id 和 quotaBytes
    document.querySelector('[data-storage-edit="src-b"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);
    assert.equal(document.getElementById('newStorageType').value, 's3', '编辑时应带出该源的类型');
    assert.equal(document.getElementById('newStorageName').value, '源B');
    assert.match(document.getElementById('submitStorageSourceBtn').textContent, /保存修改/);
    assert.notEqual(document.getElementById('cancelStorageEditBtn').style.display, 'none', '编辑时应出现取消按钮');

    document.getElementById('newStorageQuota').value = '2';
    document.getElementById('submitStorageSourceBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);
    const saveCall = calls.find(c => c[0] === 'POST' && c[1] === '/api/admin/storages' && c[2].id === 'src-b');
    assert.ok(saveCall, '编辑保存应提交到 /api/admin/storages 并带上 id');
    assert.equal(saveCall[2].quotaBytes, 2 * 1024 ** 3, '输入 2 表示 2GB，提交时换算为字节');
    assert.equal(saveCall[2].type, 's3');

    // 保存后表单复位，避免下次新增沿用上一次的编辑目标
    assert.match(document.getElementById('submitStorageSourceBtn').textContent, /添加存储源/);
    assert.equal(document.getElementById('cancelStorageEditBtn').style.display, 'none');

    window.revokeSessions(2, 'bob');
    await tick(20);
    assert.ok(calls.some(c => c[0] === 'POST' && c[1] === '/api/admin/revoke-sessions' && c[2].userId === 2));
    assert.deepEqual(errors, []);
});

test('admin.html：存储源支持网格与表格切换，并保持操作和展开状态', async () => {
    const { window, document, inline, errors } = boot('admin.html');
    const calls = [];
    stubAxios(window, {
        'GET /api/user/me': { data: { id: 9, username: 'operator', isAdmin: false, permissions: { storageRead: true, storageManage: true } } },
        'GET /api/admin/storages': { data: {
            defaultStorageId: 'dav-main',
            localStorageAvailable: false,
            storages: [
                {
                    id: 'dav-main', name: 'NAS', type: 'webdav', enabled: true, hasSecret: true, quotaBytes: 0,
                    usage: { bytes: 1024, files: 2, percent: null },
                    contents: { files: 2, folders: 1, mounts: 1, versions: 0 },
                    mounts: [{ id: 21, name: '资料', path: '/docs', ownerName: 'operator', ownedByCurrentUser: true }]
                },
                {
                    id: 's3-archive', name: 'Archive', type: 's3', enabled: false, hasSecret: true, quotaBytes: 2048,
                    usage: { bytes: 512, files: 1, percent: 25 },
                    contents: { files: 1, folders: 0, mounts: 0, versions: 1 }, mounts: []
                }
            ],
            orphanUsage: []
        } }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(60);

    const list = document.getElementById('storageSourceList');
    const gridButton = document.querySelector('[data-storage-view="grid"]');
    const tableButton = document.querySelector('[data-storage-view="table"]');
    assert.ok(list.classList.contains('storage-source-grid'));
    assert.equal(list.querySelectorAll('.storage-source-card').length, 2);
    assert.equal(gridButton.getAttribute('aria-pressed'), 'true');
    assert.equal(tableButton.getAttribute('aria-pressed'), 'false');

    const firstCard = list.querySelector('[data-storage-card="dav-main"]');
    firstCard.open = true;
    const callsBeforeSwitch = calls.length;
    click(window, tableButton);
    assert.equal(list.dataset.view, 'table');
    assert.ok(list.classList.contains('is-table'));
    assert.ok(!list.classList.contains('storage-source-grid'));
    assert.equal(tableButton.getAttribute('aria-pressed'), 'true');
    assert.equal(gridButton.getAttribute('aria-pressed'), 'false');
    assert.equal(list.querySelectorAll('.storage-source-table tbody tr').length, 2);
    const tableRow = list.querySelector('[data-storage-row="dav-main"]');
    assert.match(tableRow.textContent, /NAS/);
    assert.match(tableRow.textContent, /不限容量/);
    assert.match(tableRow.textContent, /资料/);
    assert.ok(tableRow.querySelector('[data-storage-edit="dav-main"]'));
    assert.ok(tableRow.querySelector('[data-storage-delete="dav-main"]'));
    assert.equal(calls.length, callsBeforeSwitch, 'changing views should re-render locally without an API request');
    assert.equal(window.localStorage.getItem('webdisk.admin.storage-source-view'), 'table');

    click(window, gridButton);
    assert.ok(list.classList.contains('storage-source-grid'));
    assert.equal(list.dataset.view, 'grid');
    assert.equal(list.querySelector('[data-storage-card="dav-main"]').open, true,
        'switching back to grid restores the open card');
    assert.equal(window.localStorage.getItem('webdisk.admin.storage-source-view'), 'grid');
    assert.deepEqual(errors, []);
});

test('admin.html：存储源管理权限只开放存储区域，普通用户无权时拒绝进入', async () => {
    const manager = boot('admin.html');
    const managerCalls = [];
    stubAxios(manager.window, {
        'GET /api/user/me': { data: { id: 9, username: 'operator', isAdmin: false, permissions: { storageRead: true, storageManage: true } } },
        'GET /api/admin/storages': { data: { defaultStorageId: null, storages: [], orphanUsage: [] } }
    }, managerCalls);
    await tick(100);
    manager.inline.forEach(code => manager.window.eval(code));
    manager.document.dispatchEvent(new manager.window.Event('DOMContentLoaded'));
    await tick(60);

    const storageSection = manager.document.getElementById('multiStorageSection');
    assert.equal(storageSection.hidden, false, '有存储源管理权限的普通用户可访问存储管理区');
    assert.ok([...manager.document.querySelectorAll('.section')]
        .filter(section => section !== storageSection).every(section => section.hidden),
    '存储源管理者不能看到其他管理员功能');
    assert.match(manager.document.querySelector('.admin-container h2').textContent, /存储源管理/);
    assert.ok(!managerCalls.some(call => call[1].includes('/api/admin/users-with-quota')));
    assert.deepEqual(manager.errors, []);

    const viewer = boot('admin.html');
    const viewerCalls = [];
    stubAxios(viewer.window, {
        'GET /api/user/me': { data: { id: 10, username: 'viewer', isAdmin: false, permissions: { storageRead: true, storageManage: false } } }
    }, viewerCalls);
    await tick(100);
    viewer.inline.forEach(code => viewer.window.eval(code));
    viewer.document.dispatchEvent(new viewer.window.Event('DOMContentLoaded'));
    await tick(30);
    assert.ok([...viewer.document.querySelectorAll('.section')].every(section => section.hidden),
        '无存储源管理权限的普通用户看不到管理区');
    assert.equal(viewer.document.querySelector('.admin-container h2').textContent, '权限不足');
    assert.deepEqual(viewerCalls.map(call => call[1]), ['/api/user/me']);
    assert.deepEqual(viewer.errors, []);
});

test('admin.html：添加存储源可选择本地类型，并根据 Node 能力控制表单', async () => {
    const { window, document, inline, errors } = boot('admin.html');
    const calls = [];
    let created = [];
    stubAxios(window, {
        'GET /api/user/me': { data: { id: 1, username: 'admin', isAdmin: true, permissions: { storageRead: true, storageManage: true } } },
        'GET /api/admin/storage-mode': { data: { mode: 'webdav', available: ['s3', 'webdav', 'telegram', 'r2'], r2Bound: false } },
        'GET /api/admin/storages': () => ({ data: { defaultStorageId: 'webdav-1', storages: created, orphanUsage: [], localStorageAvailable: true } }),
        'POST /api/admin/storages': (url) => ({ data: { success: true, id: 'new' } }),
        'POST /api/admin/storage-test': { data: { success: true, message: '连接成功', latencyMs: 5 } },
        'GET /api/admin/users-with-quota': { data: { users: [] } },
        'GET /api/admin/invites': { data: { invites: [] } },
        'GET /api/admin/metrics': { data: { series: [], users: [] } },
        'GET /api/admin/audit': { data: { logs: [] } }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(60);

    const submit = () => document.getElementById('submitStorageSourceBtn')
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    const changeType = (type) => {
        const sel = document.getElementById('newStorageType');
        sel.value = type;
        sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    };

    // 1) 空列表时自动展开添加表单，别让人在空表里找入口
    assert.equal(document.getElementById('addStorageDetails').open, true, '没有任何源时应自动展开添加表单');

    // 2) 加一个 WebDAV 源
    changeType('webdav');
    assert.notEqual(document.getElementById('newStorageWebdavFields').style.display, 'none');
    assert.equal(document.getElementById('newStorageS3Fields').style.display, 'none', '选 WebDAV 时不应显示 S3 字段');
    document.getElementById('newStorageName').value = '家里 NAS';
    document.getElementById('newStorageWebdavEndpoint').value = 'http://127.0.0.1:9101';
    document.getElementById('newStorageQuota').value = '300';
    // 添加时直接填挂载目录名，不用再去「目录挂载」填目录 ID
    document.getElementById('newStorageMountName').value = '家里 NAS';
    document.getElementById('newStorageMountPath').value = '/photos';
    submit();
    await tick(30);

    let call = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storages').pop();
    assert.equal(call[2].type, 'webdav');
    assert.equal(call[2].name, '家里 NAS');
    assert.equal(call[2].quotaBytes, 300 * 1024 ** 3, '输入 300 应作为 300GB，而不是 300B');
    assert.equal(call[2].mountFolder, '家里 NAS', '应把挂载目录名一起提交');
    assert.equal(call[2].mountPath, '/photos');
    assert.equal(call[2].config.endpoint, 'http://127.0.0.1:9101');
    assert.equal(call[2].id, undefined, '新增时不应带 id');

    // 3) 紧接着再加一个 S3 源——类型必须能真的切过去
    changeType('s3');
    assert.notEqual(document.getElementById('newStorageS3Fields').style.display, 'none');
    assert.equal(document.getElementById('newStorageWebdavFields').style.display, 'none', '选 S3 时不应显示 WebDAV 字段');
    document.getElementById('newStorageName').value = '主 S3';
    document.getElementById('newStorageS3Endpoint').value = 'http://127.0.0.1:9301';
    document.getElementById('newStorageS3Bucket').value = 'bucket';
    submit();
    await tick(30);

    call = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storages').pop();
    assert.equal(call[2].type, 's3', '第二次添加必须是 S3，而不是沿用上一次的 WebDAV');
    assert.equal(call[2].config.bucketName, 'bucket');
    assert.equal(call[2].config.endpoint, 'http://127.0.0.1:9301');
    assert.equal(document.getElementById('newStorageQuota').value, '', '添加后表单应复位，避免把上限带错');
    assert.equal(document.getElementById('newStorageMountName').value, '', '挂载目录名也要复位，否则第二个源会沿用');
    assert.equal(document.getElementById('newStorageMountPath').value, '/');

    // 4) Node 自托管返回能力标志后，启用本地文件系统源并只提交根目录下的相对目录
    assert.equal(document.querySelector('#newStorageType option[value="local"]').disabled, false);
    changeType('local');
    assert.notEqual(document.getElementById('newStorageLocalFields').style.display, 'none');
    assert.equal(document.getElementById('newStorageWebdavFields').style.display, 'none');
    assert.match(document.getElementById('newStorageMountPathLabel').textContent, /本地目录路径/);
    document.getElementById('newStorageName').value = '本地归档';
    document.getElementById('newStorageLocalDirectory').value = 'archive';
    submit();
    await tick(30);
    call = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storages').pop();
    assert.equal(call[2].type, 'local');
    assert.equal(call[2].config.directory, 'archive');
    assert.deepEqual(Object.keys(call[2].config), ['directory']);

    // 5) 「测试这个配置」按 type + config 提交，不走全局 mode
    document.getElementById('newStorageType').value = 'webdav';
    document.getElementById('newStorageWebdavEndpoint').value = 'http://dav.example';
    window.testNewStorageSource();
    await tick(30);
    const testCall = calls.filter(c => c[0] === 'POST' && c[1] === '/api/admin/storage-test').pop();
    assert.equal(testCall[2].type, 'webdav');
    assert.equal(testCall[2].config.endpoint, 'http://dav.example');

    assert.deepEqual(errors, []);
});

test('admin.html：添加存储源失败时显示后端原因，且不清空已填内容', async () => {
    const { window, document, inline, errors } = boot('admin.html');
    const calls = [];
    stubAxios(window, {
        'GET /api/user/me': { data: { id: 1, username: 'admin', isAdmin: true, permissions: { storageRead: true, storageManage: true } } },
        'GET /api/admin/storage-mode': { data: { mode: 'webdav', available: ['s3', 'webdav', 'telegram', 'r2'], r2Bound: false } },
        'GET /api/admin/storages': { data: { defaultStorageId: null, storages: [], orphanUsage: [] } },
        // 后端 400：桩没有 status 概念，直接抛一个 axios 形状的错误
        'POST /api/admin/storages': () => {
            const err = new Error('Request failed with status code 400');
            err.response = { status: 400, data: { success: false, message: '挂载路径不合法：/../etc。请填写存储源内的绝对路径（以 / 开头，不能包含 ..）' } };
            throw err;
        },
        'GET /api/admin/users-with-quota': { data: { users: [] } },
        'GET /api/admin/invites': { data: { invites: [] } },
        'GET /api/admin/metrics': { data: { series: [], users: [] } },
        'GET /api/admin/audit': { data: { logs: [] } }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(60);

    document.getElementById('newStorageType').value = 'webdav';
    document.getElementById('newStorageType').dispatchEvent(new window.Event('change', { bubbles: true }));
    document.getElementById('newStorageName').value = '坏路径源';
    document.getElementById('newStorageWebdavEndpoint').value = 'http://127.0.0.1:9101';
    document.getElementById('newStorageMountName').value = '坏路径目录';
    document.getElementById('newStorageMountPath').value = '/../etc';
    document.getElementById('submitStorageSourceBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(60);

    // 后端的原话要显示出来，否则用户不知道哪里填错了
    const msg = document.getElementById('statusMsg');
    assert.match(msg.textContent, /挂载路径不合法/, '应显示后端返回的原因');
    assert.match(msg.className, /msg-error/);

    // 失败时保留用户已填的内容，方便改了再提交
    assert.equal(document.getElementById('newStorageName').value, '坏路径源');
    assert.equal(document.getElementById('newStorageMountPath').value, '/../etc');
    assert.deepEqual(errors, []);
});

test('editor.html：加载 / Markdown 预览 / 历史版本 / 保存', async () => {
    const { window, document, inline, errors } = boot('editor.html', { url: 'http://localhost/editor.html?id=f1&name=readme.md' });
    const calls = [];
    let loseFirstSaveReply = true;
    window.console.error = () => {};
    stubAxios(window, {
        'GET /api/user/me': { data: { isAdmin: true, permissions: { storageRead: true, write: true } } },
        'GET /download/proxy/f1': { data: '# Title\n\nbody' },
        'GET /api/file/versions': { data: { versions: [{ id: 3, size: 5, createdAt: 1700000000000 }] } },
        'POST /api/file/version/restore': { data: { success: true } },
        'POST /api/file/save': () => {
            if (loseFirstSaveReply) {
                loseFirstSaveReply = false;
                throw new Error('simulated lost save response');
            }
            return { data: { success: true, state: 'committed' } };
        }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    await tick(30);

    assert.equal(document.getElementById('editor').value, '# Title\n\nbody');
    assert.equal(document.getElementById('saveBtn').disabled, false);

    click(window, document.getElementById('previewBtn'));
    assert.match(document.getElementById('preview').innerHTML, /markdown-body/);
    assert.equal(document.getElementById('preview').style.display, 'block');

    click(window, document.getElementById('versionsBtn'));
    await tick(30);
    assert.equal(document.getElementById('versions-panel').style.display, 'block');
    assert.equal(document.querySelectorAll('#versionsList .version-item').length, 1);

    document.getElementById('editor').value = 'changed';
    click(window, document.getElementById('saveBtn'));
    await tick(30);
    const saveCalls = calls.filter(c => c[0] === 'POST' && c[1] === '/api/file/save');
    assert.equal(saveCalls.length, 2, 'a lost response is retried once with the same idempotency key');
    assert.ok(saveCalls.every(c => c[2].content === 'changed'));
    assert.equal(saveCalls[0][2].operationId, saveCalls[1][2].operationId);
    assert.deepEqual(errors, []);
});

test('editor.html：只读用户不能看到保存或历史版本恢复操作', async () => {
    const { window, document, inline, errors } = boot('editor.html', { url: 'http://localhost/editor.html?id=f1&name=readme.md' });
    const calls = [];
    const alerts = [];
    window.alert = message => alerts.push(String(message));
    stubAxios(window, {
        'GET /api/user/me': { data: { isAdmin: false, permissions: { storageRead: true, write: false } } },
        'GET /download/proxy/f1': { data: '# Read only' },
        'GET /api/file/versions': { data: { versions: [{ id: 3, size: 5, createdAt: 1700000000000 }] } },
        'POST /api/file/save': { data: { success: true } },
        'POST /api/file/version/restore': { data: { success: true } }
    }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));
    await tick(30);

    assert.equal(document.getElementById('saveBtn').style.display, 'none');
    assert.equal(document.getElementById('versionsBtn').style.display, '');
    document.getElementById('versionsBtn').click();
    await tick(20);
    assert.equal(document.querySelectorAll('#versionsList .restore').length, 0);
    assert.equal(document.querySelectorAll('#versionsList .download').length, 1);

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
    await tick(10);
    assert.ok(!calls.some(call => call[0] === 'POST' && call[1] === '/api/file/save'));
    assert.deepEqual(alerts, ['当前账号没有写入权限']);
    assert.deepEqual(errors, []);
});

test('register.html：密码确认与邀请码提交', async () => {
    const { window, document, inline, errors } = boot('register.html');
    const calls = [];
    stubAxios(window, { 'POST /register': { data: '<html>login</html>' } }, calls);

    await tick(100);
    inline.forEach(code => window.eval(code));

    document.getElementById('password').value = 'secret123';
    document.getElementById('confirm_password').value = 'different';
    submit(window, document.getElementById('registerForm'));
    await tick(20);
    assert.match(document.getElementById('errorMessage').textContent, /不一致/);
    assert.equal(calls.length, 0, '密码不一致时不应发请求');

    document.getElementById('confirm_password').value = 'secret123';
    document.getElementById('username').value = 'alice';
    document.getElementById('inviteCode').value = 'abcd-efgh-jklm';
    submit(window, document.getElementById('registerForm'));
    await tick(30);

    const post = calls.find(c => c[0] === 'POST' && c[1] === '/register');
    assert.ok(post, '应提交注册请求');
    assert.equal(post[2].get('username'), 'alice');
    assert.equal(post[2].get('inviteCode'), 'abcd-efgh-jklm');
    assert.equal(post[2].get('password'), 'secret123');

    assert.equal(document.getElementById('password').required, false, '普通用户注册密码可以留空');
    assert.equal(document.getElementById('confirm_password').required, false);
    assert.equal(document.getElementById('password').hasAttribute('maxlength'), false, '密码输入不设长度上限');
    document.getElementById('username').value = 'blank-user';
    document.getElementById('inviteCode').value = '';
    document.getElementById('password').value = '';
    document.getElementById('confirm_password').value = '';
    submit(window, document.getElementById('registerForm'));
    await tick(30);
    const blankPost = calls.filter(c => c[0] === 'POST' && c[1] === '/register').at(-1);
    assert.equal(blankPost[2].get('password'), '', '空密码应发给服务器校验/创建');
    assert.deepEqual(errors, []);
});

test('account password inputs allow empty values and have no password maxlength', () => {
    const loginPage = boot('login.html');
    const loginPassword = loginPage.document.getElementById('password');
    assert.equal(loginPassword.required, false);
    assert.equal(loginPassword.hasAttribute('maxlength'), false);

    const adminPage = boot('admin.html');
    const newPassword = adminPage.document.getElementById('newPassword');
    assert.equal(newPassword.type, 'password');
    assert.equal(newPassword.required, false);
    assert.equal(newPassword.hasAttribute('maxlength'), false);

    const managerPage = boot('manager.html');
    for (const id of ['oldPasswordInput', 'newPasswordInput']) {
        const input = managerPage.document.getElementById(id);
        assert.equal(input.required, false);
        assert.equal(input.hasAttribute('maxlength'), false);
    }
});
