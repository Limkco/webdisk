import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { readPublic, tick } from './helpers.mjs';

const backupPage = `<!doctype html><html><body>
    <div id="backupStatus"></div><div id="backupHistory"></div>
    <p id="backupEncryptionStatus"></p>
    <input id="backupEnabled" type="checkbox"><input id="backupPath" value="webdisk-backups">
    <input id="backupFrequencyHours" value="24"><input id="backupRetentionCount" value="7">
    <input id="backupOnChange" type="checkbox"><input id="backupDebounceMinutes" value="15">
    <input id="backupPassphrase" type="password"><select id="backupStorageId"></select>
    <div id="backupDestinationHelp"></div>
    <button id="saveBackupSettingsBtn"></button><button id="runBackupNowBtn" disabled></button>
    <button id="downloadBackupBtn" disabled></button><button id="restoreBackupFileBtn" disabled></button>
    <input id="restoreBackupFile" type="file">
    <button id="toggleBackupWebdavManageBtn" hidden aria-expanded="false"></button>
    <div id="backupWebdavManagePanel" hidden></div>
    <span id="backupWebdavManagedName"></span><div id="backupWebdavManagedDetails"></div>
    <button id="editBackupWebdavSourceBtn"></button><button id="deleteBackupWebdavSourceBtn"></button>
    <div id="backupWebdavAddForm" style="display:none"></div><strong id="backupWebdavFormTitle"></strong>
    <input id="backupWebdavName"><input id="backupWebdavEndpoint"><input id="backupWebdavUsername"><input id="backupWebdavPassword">
    <div id="backupWebdavClearUsernameWrap" style="display:none"><input id="backupWebdavClearUsername" type="checkbox"></div>
    <div id="backupWebdavClearPasswordWrap" style="display:none"><input id="backupWebdavClearPassword" type="checkbox"></div>
    <button id="saveBackupWebdavSourceBtn"></button><button id="cancelBackupWebdavSourceBtn"></button>
</body></html>`;

const jsonResponse = (data) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
});

test('backup-only WebDAV management actions sit beside the backup source selector', () => {
    const html = readPublic('admin.html');
    const selectorIndex = html.indexOf('<select id="backupStorageId"');
    const managementIndex = html.indexOf('<div id="backupWebdavManagePanel"', selectorIndex);
    const pathIndex = html.indexOf('id="backupPath"', selectorIndex);

    assert.notEqual(selectorIndex, -1, 'backup destination selector should exist');
    assert.ok(managementIndex > selectorIndex && managementIndex < pathIndex, 'management controls should be directly under the source selector, before the next setting');
    const sourceControls = html.slice(selectorIndex, pathIndex);
    assert.match(sourceControls, /id="toggleBackupWebdavManageBtn"[^>]*hidden/);
    assert.match(sourceControls, /id="editBackupWebdavSourceBtn"/);
    assert.match(sourceControls, /id="deleteBackupWebdavSourceBtn"/);
});

test('backup page adds, edits, and deletes the backup-only WebDAV source', async () => {
    const dom = new JSDOM(backupPage, { url: 'https://webdisk.example.test/admin', runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    const calls = [];
    const confirmMessages = [];
    let dashboard = {
        settings: {
            enabled: false, storageId: '', path: 'webdisk-backups',
            frequencyHours: 24, retentionCount: 7, backupOnChange: true, changeDebounceMinutes: 15
        },
        backupWebDAV: null,
        encryptionConfigured: true,
        storages: [],
        backups: [],
        state: {}
    };
    window.confirm = message => { confirmMessages.push(message); return true; };
    window.fetch = async (url, options = {}) => {
        const pathname = new URL(url, 'https://webdisk.example.test').pathname;
        calls.push({ pathname, options });
        if (pathname === '/api/admin/backups' && options.method !== 'POST') return jsonResponse(dashboard);
        if (pathname === '/api/admin/backups/webdav-source' && options.method === 'DELETE') {
            const backupTargetCleared = dashboard.settings.storageId === 'backup-only-webdav';
            const automaticBackupDisabled = backupTargetCleared && dashboard.settings.enabled;
            dashboard = {
                ...dashboard,
                backupWebDAV: null,
                storages: dashboard.storages.filter(source => source.id !== 'backup-only-webdav'),
                settings: backupTargetCleared
                    ? { ...dashboard.settings, enabled: false, storageId: '' }
                    : dashboard.settings
            };
            return jsonResponse({
                success: true, removed: true, backupTargetCleared, automaticBackupDisabled,
                settings: dashboard.settings
            });
        }
        if (pathname === '/api/admin/backups/webdav-source' && options.method === 'POST') {
            const body = JSON.parse(options.body);
            const previous = dashboard.backupWebDAV;
            const source = {
                id: 'backup-only-webdav', type: 'webdav', name: body.name,
                endpoint: body.endpoint,
                hasUsername: body.clearUsername ? false : Boolean(body.username || previous?.hasUsername),
                hasPassword: body.clearPassword ? false : Boolean(body.password || previous?.hasPassword)
            };
            dashboard = {
                ...dashboard,
                backupWebDAV: source,
                settings: previous ? dashboard.settings : { ...dashboard.settings, storageId: source.id },
                storages: [{
                    id: source.id, type: source.type, name: source.name,
                    enabled: true, backupOnly: true
                }]
            };
            return jsonResponse({
                success: true,
                source: { id: source.id, type: source.type, name: source.name, enabled: true },
                settings: dashboard.settings
            });
        }
        return jsonResponse({ success: false, message: `Unexpected request: ${pathname}` });
    };

    window.eval(readPublic('admin-backup.js'));
    await tick(10);

    const manageButton = document.getElementById('toggleBackupWebdavManageBtn');
    const managePanel = document.getElementById('backupWebdavManagePanel');
    assert.equal(manageButton.hidden, true, 'no management action is shown before a dedicated source exists');
    assert.equal(managePanel.hidden, true, 'management details are hidden on initial page load');
    const select = document.getElementById('backupStorageId');
    assert.ok([...select.options].some(option => option.value === '__add_backup_webdav__'));
    select.value = '__add_backup_webdav__';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.notEqual(document.getElementById('backupWebdavAddForm').style.display, 'none');

    document.getElementById('backupWebdavName').value = 'Offsite DAV';
    document.getElementById('backupWebdavEndpoint').value = 'https://dav.example.test/remote.php/dav';
    document.getElementById('backupWebdavUsername').value = 'backup-user';
    document.getElementById('backupWebdavPassword').value = 'secret';
    document.getElementById('saveBackupWebdavSourceBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(20);

    const sourceRequests = () => calls.filter(call => call.pathname === '/api/admin/backups/webdav-source' && call.options.method === 'POST');
    assert.equal(sourceRequests().length, 1, 'the add form should post the dedicated WebDAV source');
    const added = JSON.parse(sourceRequests()[0].options.body);
    assert.equal(added.endpoint, 'https://dav.example.test/remote.php/dav');
    assert.equal(added.password, 'secret');
    assert.equal('mountFolder' in added, false, 'backup-only WebDAV is not mounted');
    assert.equal(select.value, 'backup-only-webdav', 'new source becomes the selected backup destination');
    assert.equal(manageButton.hidden, false, 'configured source exposes a management toggle');
    assert.equal(managePanel.hidden, true, 'management details stay collapsed by default');
    assert.match(document.getElementById('backupStatus').textContent, /不会挂载到文件列表/);

    manageButton.click();
    assert.equal(managePanel.hidden, false, 'admin can expand management controls on demand');
    assert.equal(manageButton.getAttribute('aria-expanded'), 'true');
    manageButton.click();
    assert.equal(managePanel.hidden, true, 'admin can collapse the management controls again');
    assert.equal(manageButton.getAttribute('aria-expanded'), 'false');
    manageButton.click();
    document.getElementById('editBackupWebdavSourceBtn').click();
    assert.notEqual(document.getElementById('backupWebdavAddForm').style.display, 'none');
    assert.equal(document.getElementById('backupWebdavFormTitle').textContent, '修改 WebDAV 备份源');
    assert.equal(document.getElementById('backupWebdavName').value, 'Offsite DAV');
    assert.equal(document.getElementById('backupWebdavEndpoint').value, 'https://dav.example.test/remote.php/dav');
    assert.equal(document.getElementById('backupWebdavUsername').value, '', 'saved usernames are not exposed in the dashboard');
    assert.equal(document.getElementById('backupWebdavPassword').value, '', 'the saved password is never put into the page');
    assert.notEqual(document.getElementById('backupWebdavClearPasswordWrap').style.display, 'none');

    document.getElementById('backupWebdavName').value = 'Offsite DAV repaired';
    document.getElementById('backupWebdavEndpoint').value = 'https://dav.example.test/nextcloud/dav';
    document.getElementById('backupWebdavUsername').value = 'fixed-user';
    document.getElementById('saveBackupWebdavSourceBtn').click();
    await tick(20);

    const edited = JSON.parse(sourceRequests()[1].options.body);
    assert.equal(edited.name, 'Offsite DAV repaired');
    assert.equal(edited.endpoint, 'https://dav.example.test/nextcloud/dav');
    assert.equal(edited.username, 'fixed-user');
    assert.equal(edited.password, '', 'a blank edit preserves the saved password');
    assert.equal('clearPassword' in edited, false);
    assert.equal(dashboard.backupWebDAV.name, 'Offsite DAV repaired');
    assert.equal(select.value, 'backup-only-webdav', 'editing the selected source keeps it selected');
    assert.match(document.getElementById('backupStatus').textContent, /配置已更新/);

    manageButton.click();
    document.getElementById('editBackupWebdavSourceBtn').click();
    const clearPassword = document.getElementById('backupWebdavClearPassword');
    clearPassword.checked = true;
    clearPassword.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.getElementById('backupWebdavPassword').disabled, true);
    document.getElementById('saveBackupWebdavSourceBtn').click();
    await tick(20);
    assert.equal(JSON.parse(sourceRequests()[2].options.body).clearPassword, true);
    assert.equal(dashboard.backupWebDAV.hasPassword, false);

    manageButton.click();
    document.getElementById('editBackupWebdavSourceBtn').click();
    const clearUsername = document.getElementById('backupWebdavClearUsername');
    clearUsername.checked = true;
    clearUsername.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.getElementById('backupWebdavUsername').disabled, true);
    document.getElementById('saveBackupWebdavSourceBtn').click();
    await tick(20);
    assert.equal(JSON.parse(sourceRequests()[3].options.body).clearUsername, true);
    assert.equal(dashboard.backupWebDAV.hasUsername, false);
    dashboard.settings.enabled = true;

    manageButton.click();
    document.getElementById('deleteBackupWebdavSourceBtn').click();
    await tick(20);
    const deleteRequest = calls.find(call => call.pathname === '/api/admin/backups/webdav-source' && call.options.method === 'DELETE');
    assert.ok(deleteRequest, 'management controls should call the delete API');
    assert.match(confirmMessages[0], /不会删除 WebDAV 上已有的备份文件/);
    assert.equal(dashboard.backupWebDAV, null);
    assert.equal(dashboard.settings.enabled, false);
    assert.equal(dashboard.settings.storageId, '');
    assert.equal(managePanel.hidden, true);
    assert.equal(manageButton.hidden, true);
    assert.match(document.getElementById('backupStatus').textContent, /自动备份已禁用/);
    assert.match(document.getElementById('backupStatus').textContent, /历史记录未删除/);

    dom.window.close();
});
