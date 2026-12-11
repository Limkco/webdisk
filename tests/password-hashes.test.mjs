import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

import {
    hashAccountPassword, isValidAdminPassword, passwordHashMeetsAdminMinimum,
    verifyAccountPassword
} from '../src/passwords.js';

test('account password hashes support empty and arbitrarily long passwords without bcrypt truncation', async () => {
    const emptyHash = await hashAccountPassword('');
    assert.equal(await verifyAccountPassword('', emptyHash), true);
    assert.equal(await verifyAccountPassword('not-empty', emptyHash), false);
    assert.equal(passwordHashMeetsAdminMinimum(emptyHash), false);

    const longPassword = '😀abc'.repeat(100);
    const longHash = await hashAccountPassword(longPassword);
    assert.equal(await verifyAccountPassword(longPassword, longHash), true);
    assert.equal(await verifyAccountPassword(`${longPassword}tail`, longHash), false,
        'a difference after bcrypt\'s 72-byte boundary must not be ignored');
    assert.equal(passwordHashMeetsAdminMinimum(longHash), true);
});

test('legacy raw bcrypt account hashes remain verifiable and admin password length is counted in Unicode code points', async () => {
    const legacyHash = bcrypt.hashSync('legacy-password', 4);
    assert.equal(await verifyAccountPassword('legacy-password', legacyHash), true);
    assert.equal(passwordHashMeetsAdminMinimum(legacyHash), true,
        'legacy account creation paths already enforced the 6-character minimum');

    assert.equal(isValidAdminPassword(''), false);
    assert.equal(isValidAdminPassword('12345'), false);
    assert.equal(isValidAdminPassword('123456'), true);
    assert.equal(isValidAdminPassword('😀'.repeat(5)), false);
    assert.equal(isValidAdminPassword('😀'.repeat(6)), true);
});
