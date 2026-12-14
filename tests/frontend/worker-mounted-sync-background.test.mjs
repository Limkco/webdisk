import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, readPublic, stubAxios, tick } from './helpers.mjs';

test('manager.js automatically reloads a mounted folder after its background refresh completes', async () => {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    const calls = [];
    const emptyFolder = () => ({
        contents: { folders: [], files: [] },
        path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }],
        mount: { rootFolderId: 1 }
    });
    const routes = {
        'GET /api/folder/enc-root': (url) => ({ data: url.includes('localOnly=1')
            ? { ...emptyFolder(), contents: { folders: [], files: [
                { message_id: 'remote-1', name: 'readme.txt', fileName: 'readme.txt', type: 'file', size: 11, date: 1700000000000, mimetype: 'text/plain' }
            ] }, sync: { pending: false, failed: false, completedAt: Date.now() } }
            : { ...emptyFolder(), sync: { pending: true, failed: false, completedAt: 0 } }
        }),
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: false } }
    };
    stubAxios(window, routes, calls);

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(650);

    assert.ok(calls.some(([method, url]) => method === 'GET' && url.includes('backgroundSync=1')),
        'folder open should request an immediate local listing and schedule background sync');
    assert.ok(calls.some(([method, url]) => method === 'GET' && url.includes('localOnly=1')),
        'the UI should poll sync status without starting another remote listing');
    assert.match(document.getElementById('itemGrid').textContent, /readme\.txt/,
        'the completed local mirror should replace the initial listing automatically');
    assert.deepEqual(errors, []);
});
