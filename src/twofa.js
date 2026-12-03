// TOTP 两步验证（RFC 6238，SHA-1 / 6 位 / 30 秒）
// 完全基于 WebCrypto，不依赖任何第三方库，可在 Workers 运行时直接运行。

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return output;
}

export function base32Decode(input) {
    const cleaned = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of cleaned) {
        const index = BASE32_ALPHABET.indexOf(char);
        if (index === -1) continue;
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return new Uint8Array(bytes);
}

export function generateSecret(byteLength = 20) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base32Encode(bytes);
}

async function hmacSha1(keyBytes, message) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, message);
    return new Uint8Array(signature);
}

export function timeStep(time = Date.now(), step = 30) {
    return Math.floor(time / 1000 / step);
}

export async function generateTotp(secret, { time = Date.now(), step = 30, digits = 6 } = {}) {
    const counter = timeStep(time, step);
    const buffer = new ArrayBuffer(8);
    const view = new DataView(buffer);
    view.setUint32(0, Math.floor(counter / 0x100000000));
    view.setUint32(4, counter >>> 0);

    const hash = await hmacSha1(base32Decode(secret), new Uint8Array(buffer));
    const offset = hash[hash.length - 1] & 0x0f;
    const binary = ((hash[offset] & 0x7f) << 24)
        | ((hash[offset + 1] & 0xff) << 16)
        | ((hash[offset + 2] & 0xff) << 8)
        | (hash[offset + 3] & 0xff);
    return String(binary % (10 ** digits)).padStart(digits, '0');
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

/**
 * 校验 TOTP 验证码。返回通过的时间步（用于防重放），未通过返回 null。
 * window=1 表示接受前后各 30 秒的验证码，容忍客户端时钟偏差。
 */
export async function verifyTotp(secret, code, { window = 1, time = Date.now(), step = 30 } = {}) {
    const normalized = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(normalized) || !secret) return null;

    const current = timeStep(time, step);
    for (let i = -window; i <= window; i++) {
        const candidate = await generateTotp(secret, { time: time + i * step * 1000, step });
        if (constantTimeEqual(candidate, normalized)) return current + i;
    }
    return null;
}

export function buildOtpAuthUri(secret, account, issuer = 'WebDisk') {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
    return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// 恢复码统一规范化：忽略大小写、空白与连字符，用户可以按任意一种写法输入
export function normalizeBackupCode(code) {
    return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}

// 备用恢复码：返回明文（只展示一次）与哈希（入库）
export async function generateBackupCodes(count = 8) {
    const plain = [];
    const hashed = [];
    for (let i = 0; i < count; i++) {
        // 7 字节 = 56 bit → 12 个 Base32 字符，取前 10 个（50 bit 随机），按 5+5 分组便于抄写
        const bytes = new Uint8Array(7);
        crypto.getRandomValues(bytes);
        const code = base32Encode(bytes).slice(0, 10).match(/.{1,5}/g).join('-');
        plain.push(code);
        hashed.push(await sha256Hex(code));
    }
    return { plain, hashed };
}

// 匹配恢复码：命中时返回对应的哈希（调用方据此一次性移除），未命中返回 null
export async function matchBackupCode(code, hashedCodes) {
    const normalized = normalizeBackupCode(code);
    if (!normalized || !Array.isArray(hashedCodes) || hashedCodes.length === 0) return null;

    const candidates = [normalized];
    // 兼容按 "XXXXX-XXXXX" 形式存储的哈希
    if (normalized.length === 10) candidates.push(normalized.match(/.{1,5}/g).join('-'));

    for (const candidate of candidates) {
        const hash = await sha256Hex(candidate);
        if (hashedCodes.includes(hash)) return hash;
    }
    return null;
}
