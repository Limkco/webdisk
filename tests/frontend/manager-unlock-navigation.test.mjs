import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, readPublic, stubAxios, tick } from './helpers.mjs';

function createRootResponse() {
    return { data: {
        contents: {
            folders: [{ id: 2, name: 'secret', encrypted_id: 'locked-folder', type: 'folder', is_locked: 1 }],
            files: []
        },
        path: [{ id: 1, name: '/', encrypted_id: 'root' }]
    } };
}

function lockedFolderError() {
    const error = new Error('locked');
    error.response = { status: 403, data: { error: 'LOCKED' } };
    return error;
}

async function bootManagerWithLockedFolder(routes) {
    const app = boot('manager.html', { url: 'http://localhost/view/root' });
    const calls = [];
    stubAxios(app.window, {
        'GET /api/folder/root': routes.root || createRootResponse(),
        'GET /api/folder/locked-folder': routes.locked,
        'GET /api/storage/usage': { data: { used: 0, max: 1024 } },
        'GET /api/user/me': { data: { id: 1, username: 'tester', isAdmin: false } },
        'POST /api/folder/auth': routes.auth || { data: { success: true } }
    }, calls);

    await tick(100);
    app.window.eval(readPublic('manager.js'));
    app.document.dispatchEvent(new app.window.Event('DOMContentLoaded'));
    await tick(20);
    app.document.querySelector('#itemGrid .grid-item').dispatchEvent(
        new app.window.MouseEvent('dblclick', { bubbles: true })
    );
    await tick(20);
    return { ...app, calls };
}

test('manager.js: keep the selected encrypted folder as the navigation target while unlocking', async () => {
    let unlocked = false;
    const { window, document, errors, calls } = await bootManagerWithLockedFolder({
        locked: () => {
            if (!unlocked) throw lockedFolderError();
            return { data: {
                contents: { folders: [], files: [
                    { message_id: 'secret-file', name: 'secret.txt', type: 'file', size: 1, date: 1, mimetype: 'text/plain' }
                ] },
                path: [
                    { id: 1, name: '/', encrypted_id: 'root' },
                    { id: 2, name: 'secret', encrypted_id: 'locked-folder' }
                ]
            } };
        },
        auth: () => {
            unlocked = true;
            return { data: { success: true } };
        }
    });

    assert.equal(document.getElementById('unlockModal').style.display, 'block', 'the unlock prompt should be open');
    assert.equal(window.location.pathname, '/view/locked-folder', 'the URL should stay on the selected folder while its password is entered');

    document.getElementById('unlockPasswordInput').value = 'correct-password';
    document.getElementById('unlockForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick(30);

    assert.ok(calls.some(call => call[0] === 'POST' && call[1] === '/api/folder/auth' && call[2].folderId === 'locked-folder' && call[2].password === 'correct-password'));
    assert.equal(window.location.pathname, '/view/locked-folder', 'unlocking should not navigate back to the parent folder');
    assert.match(document.getElementById('itemGrid').textContent, /secret\.txt/, 'the originally selected encrypted folder should open after unlocking');
    assert.deepEqual(errors, []);
});

test('manager.js: canceling an encrypted-folder unlock returns to its parent folder', async () => {
    const { window, document, calls } = await bootManagerWithLockedFolder({
        locked: () => { throw lockedFolderError(); }
    });

    document.getElementById('cancelUnlockBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick(30);

    assert.equal(document.getElementById('unlockModal').style.display, 'none', 'cancel should close the unlock prompt');
    assert.equal(window.location.pathname, '/view/root', 'cancel should return navigation to the parent folder');
    assert.equal(calls.filter(call => call[0] === 'GET' && call[1].startsWith('/api/folder/root?')).length, 2, 'the parent folder should be reloaded after cancel');
    assert.ok(document.querySelector('#itemGrid .grid-item'), 'the parent folder listing should be restored');
    assert.equal(calls.some(call => call[0] === 'POST' && call[1] === '/api/folder/auth'), false, 'cancel should not submit an unlock request');
});
