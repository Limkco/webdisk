import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';

import { initCrypto, encrypt, decrypt, createSignedToken, verifySignedToken, __cryptoInternals as I } from '../src/crypto.js';

// =================================================================================
// 回归：src/crypto.js 已从 node:crypto / Buffer 改为纯 Web Crypto + 纯 JS 原语
// （这样部署时不需要 nodejs_compat 兼容性标志）。这里用 node:crypto 作为对照实现，
// 确保「旧数据能解、新数据 Node 能解、签名互通」。
// =================================================================================

const SECRET = 'test-secret-0123456789';
initCrypto(SECRET);

const sha256hex = (text) => nodeCrypto.createHash('sha256').update(text).digest('hex');
const hexToBuf = (hex) => Buffer.from(hex, 'hex');

test('AES-256-CBC 符合 FIPS-197 官方向量', () => {
    const key = Uint8Array.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'.match(/../g).map(h => parseInt(h, 16)));
    const plain = Uint8Array.from('00112233445566778899aabbccddeeff'.match(/../g).map(h => parseInt(h, 16)));
    const w = I.expandKey(key);

    const cipher = new Uint8Array(16);
    I.encryptBlock(w, plain, cipher);
    assert.equal(I.toHex(cipher), '8ea2b7ca516745bfeafc49904b496089');

    const back = new Uint8Array(16);
    I.decryptBlock(w, cipher, back);
    assert.equal(I.toHex(back), '00112233445566778899aabbccddeeff');
});

test('SHA-256 符合标准测试向量', () => {
    assert.equal(I.toHex(I.sha256(new TextEncoder().encode('abc'))),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(I.toHex(I.sha256(new TextEncoder().encode(''))),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('encrypt/decrypt 与 node:crypto 双向互通（旧链接不会失效）', () => {
    const key = nodeCrypto.createHash('sha256').update(SECRET).digest();

    for (const text of ['1', '42', 'a'.repeat(16), 'x'.repeat(100), '中文文件夹ID', '']) {
        // 我们加密 → node 能解
        const [ivHex, dataHex] = encrypt(text).split(':');
        const decipher = nodeCrypto.createDecipheriv('aes-256-cbc', key, hexToBuf(ivHex));
        const plain = Buffer.concat([decipher.update(hexToBuf(dataHex)), decipher.final()]).toString();
        assert.equal(plain, text, `node 应能解开我们加密的 ${JSON.stringify(text)}`);

        // node 加密 → 我们能解
        const iv = nodeCrypto.randomBytes(16);
        const cipher = nodeCrypto.createCipheriv('aes-256-cbc', key, iv);
        const legacy = iv.toString('hex') + ':' + Buffer.concat([cipher.update(Buffer.from(text)), cipher.final()]).toString('hex');
        assert.equal(decrypt(legacy), text, `应能解开 node 加密的 ${JSON.stringify(text)}`);
    }
});

test('decrypt 对异常输入返回 null 而不是抛错', () => {
    for (const bad of [null, '', 'nonsense', 'zz:zz', 'aa:bb', 'a'.repeat(32) + ':' + 'b'.repeat(10)]) {
        assert.equal(decrypt(bad), null);
    }
});

test('签名凭证与 node:crypto 的 HMAC-SHA256 一致，且能互相校验', () => {
    const authKey = nodeCrypto.createHash('sha256').update(SECRET + ':auth-token').digest();

    const token = createSignedToken('share:abc', 60_000);
    const [expiresAt, signature] = token.split('.');
    const expected = nodeCrypto.createHmac('sha256', authKey).update(`share:abc:${expiresAt}`).digest('base64url');
    assert.equal(signature, expected);

    assert.equal(verifySignedToken('share:abc', token), true);
    assert.equal(verifySignedToken('share:other', token), false, '作用域不同必须拒绝');
    assert.equal(verifySignedToken('share:abc', `${Number(expiresAt) + 60_000}.${signature}`), false, '篡改过期时间必须拒绝');

    // node 生成的同样格式凭证，我们也能验证（跨版本兼容）
    const at = Date.now() + 60_000;
    const legacy = `${at}.${nodeCrypto.createHmac('sha256', authKey).update(`folder:1:23:${at}`).digest('base64url')}`;
    assert.equal(verifySignedToken('folder:1:23', legacy), true);
});

test('Web Crypto 缺失或随机源异常时加密 fail-closed，不回退到 Math.random', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const originalRandom = Math.random;
    try {
        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
        Math.random = () => 0.25;
        const errors = [];
        const originalError = console.error;
        console.error = (...args) => errors.push(args);
        try {
            assert.equal(encrypt('fallback-random'), null);
            assert.equal(encrypt(null), null);
        } finally {
            console.error = originalError;
        }
        assert.equal(errors.length, 1, 'null input returns before trying to draw an IV');
        assert.equal(errors[0][0], 'Encrypt error:');

        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: { getRandomValues() { throw new Error('rng unavailable'); } }
        });
        const thrownErrors = [];
        console.error = (...args) => thrownErrors.push(args);
        try {
            assert.equal(encrypt('will-fail'), null);
        } finally {
            console.error = originalError;
        }
        assert.equal(thrownErrors.length, 1);
        assert.equal(thrownErrors[0][0], 'Encrypt error:');
    } finally {
        Math.random = originalRandom;
        Object.defineProperty(globalThis, 'crypto', descriptor);
    }
});

test('invalid secret conversion warns only once and decrypt exceptions return null', () => {
    const warnings = [];
    const errors = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args) => warnings.push(args);
    console.error = (...args) => errors.push(args);
    try {
        initCrypto({ toString() { throw new Error('cannot stringify'); } });
        initCrypto(null);
        initCrypto(undefined);
        assert.equal(warnings.length, 1);
        assert.equal(errors.length, 1);
        assert.equal(warnings[0][0].includes('SESSION_SECRET'), true);
        assert.equal(decrypt({ toString() { throw new Error('invalid token object'); } }), null);
    } finally {
        console.warn = originalWarn;
        console.error = originalError;
        initCrypto(SECRET);
    }
});

test('signed-token verification rejects malformed, expired, oversized, and altered values', () => {
    const future = Date.now() + 60_000;
    const signature = createSignedToken('scope:matrix', 60_000).split('.')[1];
    for (const value of [null, undefined, 1, '', 'missing-dot', '.sig', 'nope.sig', `${Date.now() - 1}.${signature}`, `${future}.`, `${future}.${'x'.repeat(129)}`, `${future}.short`]) {
        assert.equal(verifySignedToken('scope:matrix', value), false, `reject ${String(value).slice(0, 30)}`);
    }
});

test('签名凭证默认 1 小时后过期', () => {
    const token = createSignedToken('scope:x');
    const expiresAt = Number(token.split('.')[0]);
    const delta = expiresAt - Date.now();
    assert.ok(delta > 3590_000 && delta <= 3600_000, `ttl 应约等于 1 小时，实际 ${delta}ms`);
});

test('切换密钥后旧签名失效（initCrypto 真的换了密钥）', () => {
    const token = createSignedToken('scope:rotate', 60_000);
    initCrypto('another-secret-abcdefgh');
    try {
        assert.equal(verifySignedToken('scope:rotate', token), false);
    } finally {
        initCrypto(SECRET);
    }
    assert.equal(verifySignedToken('scope:rotate', createSignedToken('scope:rotate', 60_000)), true);
});

test('Cloudflare Worker 源码不引用 node: 内建模块（nodejs_compat 不再是必需）', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const root = new URL('../src/', import.meta.url);
    const files = await readdir(root, { recursive: true });
    const offenders = [];
    for (const file of files) {
        if (!file.endsWith('.js') || file.startsWith('node/')) continue;
        const content = await readFile(new URL(file, root), 'utf8');
        if (/from ['"]node:/.test(content) || /require\(['"]node:/.test(content)) offenders.push(file);
    }
    assert.deepEqual(offenders, [], `这些文件仍然引用 node: 内建模块：${offenders.join(', ')}`);
});
