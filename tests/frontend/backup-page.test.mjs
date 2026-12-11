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
    <div id="backupWebdavAddForm" style="display:none"></div>
    <input id="backupWebdavName"><input id="backupWebdavEndpoint"><input id="backupWebdavUsername"><input id="backupWebdavPassword">
    <button id="saveBackupWebdavSourceBtn"></button><button id="cancelBackupWebdavSourceBtn"></button>
</body></html>`;

const jsonResponse = (data) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
});

test('backup selector opens the add-WebDAV form and selects the unmounted backup-only source', async () => {
    const dom = new JSDOM(backupPage, { url: 'https://webdisk.example.test/admin', runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    const calls = [];
    let dashboard = {
        settings: {
            enabled: false, storageId: '', path: 'webdisk-backups',
            frequencyHours: 24, retentionCount: 7, backupOnChange: true, changeDebounceMinutes: 15
        },
        encryptionConfigured: true,
        storages: [],
        backups: [],
        state: {}
    };
    window.confirm = () => true;
    window.fetch = async (url, options = {}) => {
        const pathname = new URL(url, 'https://webdisk.example.test').pathname;
        calls.push({ pathname, options });
        if (pathname === '/api/admin/backups' && options.method !== 'POST') return jsonResponse(dashboard);
        if (pathname === '/api/admin/backups/webdav-source') {
            const body = JSON.parse(options.body);
            dashboard = {
                ...dashboard,
                settings: { ...dashboard.settings, storageId: 'backup-only-webdav' },
                storages: [{
                    id: 'backup-only-webdav', type: 'webdav', name: body.name,
                    enabled: true, backupOnly: true
                }]
            };
            return jsonResponse({ success: true, source: dashboard.storages[0], settings: dashboard.settings });
        }
        return jsonResponse({ success: false, message: `Unexpected request: ${pathname}` });
    };

    window.eval(readPublic('admin-backup.js'));
    await tick(10);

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

    const addRequest = calls.find(call => call.pathname === '/api/admin/backups/webdav-source');
    assert.ok(addRequest, 'the form should post the dedicated WebDAV source');
    const submitted = JSON.parse(addRequest.options.body);
    assert.equal(submitted.endpoint, 'https://dav.example.test/remote.php/dav');
    assert.equal(submitted.password, 'secret');
    assert.equal('mountFolder' in submitted, false, 'backup-only WebDAV is not mounted');
    assert.equal(select.value, 'backup-only-webdav', 'new source becomes the selected backup destination');
    assert.match(document.getElementById('backupStatus').textContent, /不会挂载到文件列表/);

    dom.window.close();
});
