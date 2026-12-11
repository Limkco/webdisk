import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import bcrypt from '../src/bcrypt-random.js';

test('bcrypt random fallback uses Web Crypto and fails closed when it is unavailable', () => {
    const originalLoad = Module._load;
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const selfDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'self');
    Module._load = function (request, parent, isMain) {
        if (request === 'crypto') throw new Error('node crypto disabled for fallback test');
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        Object.defineProperty(globalThis, 'self', { configurable: true, value: undefined });
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: { getRandomValues(bytes) { bytes.fill(0x5a); return bytes; } }
        });
        const salt = bcrypt.genSaltSync(4);
        assert.match(salt, /^\$2a\$04\$/);
        const hash = bcrypt.hashSync('fallback-secret', salt);
        assert.equal(bcrypt.compareSync('fallback-secret', hash), true);
        assert.equal(bcrypt.compareSync('wrong-secret', hash), false);

        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
        assert.throws(() => bcrypt.genSaltSync(4), /当前运行环境缺少 Web Crypto 随机源/);
    } finally {
        Module._load = originalLoad;
        if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
        else delete globalThis.crypto;
        if (selfDescriptor) Object.defineProperty(globalThis, 'self', selfDescriptor);
        else delete globalThis.self;
    }
});
