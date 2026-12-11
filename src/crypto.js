// =================================================================================
// 密码学原语：只依赖 Web Crypto（crypto.subtle / crypto.getRandomValues）
// ---------------------------------------------------------------------------------
// 这样打包产物里不再有 `node:crypto` / `node:buffer`，部署时不需要 `nodejs_compat`
// 兼容性标志。所有函数都是同步接口，密钥在模块加载时就派生好（内存里）。
//
// - SECRET_KEY：仅用于“文件夹 ID 混淆”（AES-256-CBC，输出 <iv>:<密文> 的 hex）
// - AUTH_KEY：给解锁凭证（分享密码 / 文件夹密码 / 上传票据）做 HMAC-SHA256 签名
// =================================================================================

const FALLBACK_SECRET = 'default-fallback-key-2024-secure';
const IV_LENGTH = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------- hex / base64url
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function toHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
    return out;
}

function fromHex(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
}

function toBase64Url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------------------------------------------------------------- SHA-256 / HMAC
// 同步实现：crypto.subtle 是异步 API，这里用纯 JS 的 SHA-256，接口保持同步，
// 调用方（data.js 的 map 里、worker 的路由里）不需要改造成 async。
const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

function sha256(bytes) {
    const length = bytes.length;
    // padding：1 bit + 补零 + 64bit 长度，保证总长是 64 字节的倍数
    const withOne = length + 1;
    const totalLen = Math.ceil((withOne + 8) / 64) * 64;
    const padded = new Uint8Array(totalLen);
    padded.set(bytes);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(totalLen - 8, Math.floor(length / 0x20000000), false);
    view.setUint32(totalLen - 4, (length << 3) >>> 0, false);

    const H = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    const W = new Uint32Array(64);

    for (let off = 0; off < totalLen; off += 64) {
        for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
            const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
            W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
        }

        let a = H[0], b = H[1], c = H[2], d = H[3];
        let e = H[4], f = H[5], g = H[6], h = H[7];

        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            h = g; g = f; f = e; e = (d + temp1) >>> 0;
            d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }

        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
        H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
        H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, H[i], false);
    return out;
}

function concatBytes(...parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

// HMAC-SHA256（RFC 2104）。blockSize = 64 字节。
function hmacSha256(key, message) {
    let normalized = key.length > 64 ? sha256(key) : key;
    const ipad = new Uint8Array(64).fill(0x36);
    const opad = new Uint8Array(64).fill(0x5c);
    for (let i = 0; i < normalized.length; i++) {
        ipad[i] ^= normalized[i];
        opad[i] ^= normalized[i];
    }
    return sha256(concatBytes(opad, sha256(concatBytes(ipad, message))));
}

// ---------------------------------------------------------------- AES-256-CBC
// 只用于“混淆文件夹 ID”，不用于加密用户数据；这里用纯 JS 实现以保持同步接口，
// 且避免依赖 node:crypto 的 createCipheriv。
const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);

// GF(2^8) 乘法，不可约多项式 0x11b
function gfMul(a, b) {
    let p = 0;
    for (let i = 0; i < 8; i++) {
        if (b & 1) p ^= a;
        const hi = a & 0x80;
        a = (a << 1) & 0xff;
        if (hi) a ^= 0x1b;
        b >>= 1;
    }
    return p;
}

const rotl8 = (v, n) => ((v << n) | (v >>> (8 - n))) & 0xff;

(function buildSBoxes() {
    for (let i = 0; i < 256; i++) {
        // 乘法逆元（0 映射到 0），再套 AES 仿射变换
        let inv = 0;
        if (i !== 0) {
            for (let b = 1; b < 256; b++) {
                if (gfMul(i, b) === 1) { inv = b; break; }
            }
        }
        SBOX[i] = (inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63) & 0xff;
    }
    for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
})();

// 轮变换：直接按 FIPS-197 写，便于对照标准测试向量验证（只处理十几字节，性能无关紧要）
function subBytes(state) {
    for (let i = 0; i < 16; i++) state[i] = SBOX[state[i]];
}

function invSubBytes(state) {
    for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]];
}

// ShiftRows：第 r 行整体左移 r（state[4c + r] 表示第 r 行第 c 列）
function shiftRows(state) {
    const tmp = state.slice();
    for (let r = 1; r < 4; r++) {
        for (let c = 0; c < 4; c++) state[4 * c + r] = tmp[4 * ((c + r) % 4) + r];
    }
}

function invShiftRows(state) {
    const tmp = state.slice();
    for (let r = 1; r < 4; r++) {
        for (let c = 0; c < 4; c++) state[4 * ((c + r) % 4) + r] = tmp[4 * c + r];
    }
}

function mixColumns(state) {
    for (let c = 0; c < 4; c++) {
        const a0 = state[4 * c], a1 = state[4 * c + 1], a2 = state[4 * c + 2], a3 = state[4 * c + 3];
        state[4 * c]     = gfMul(a0, 2) ^ gfMul(a1, 3) ^ a2 ^ a3;
        state[4 * c + 1] = a0 ^ gfMul(a1, 2) ^ gfMul(a2, 3) ^ a3;
        state[4 * c + 2] = a0 ^ a1 ^ gfMul(a2, 2) ^ gfMul(a3, 3);
        state[4 * c + 3] = gfMul(a0, 3) ^ a1 ^ a2 ^ gfMul(a3, 2);
    }
}

function invMixColumns(state) {
    for (let c = 0; c < 4; c++) {
        const a0 = state[4 * c], a1 = state[4 * c + 1], a2 = state[4 * c + 2], a3 = state[4 * c + 3];
        state[4 * c]     = gfMul(a0, 0x0e) ^ gfMul(a1, 0x0b) ^ gfMul(a2, 0x0d) ^ gfMul(a3, 0x09);
        state[4 * c + 1] = gfMul(a0, 0x09) ^ gfMul(a1, 0x0e) ^ gfMul(a2, 0x0b) ^ gfMul(a3, 0x0d);
        state[4 * c + 2] = gfMul(a0, 0x0d) ^ gfMul(a1, 0x09) ^ gfMul(a2, 0x0e) ^ gfMul(a3, 0x0b);
        state[4 * c + 3] = gfMul(a0, 0x0b) ^ gfMul(a1, 0x0d) ^ gfMul(a2, 0x09) ^ gfMul(a3, 0x0e);
    }
}

const subWord = (x) => ((SBOX[(x >>> 24) & 0xff] << 24) | (SBOX[(x >>> 16) & 0xff] << 16) |
    (SBOX[(x >>> 8) & 0xff] << 8) | SBOX[x & 0xff]) >>> 0;

function expandKey(key) {
    // AES-256：Nk=8，Nr=14，共 60 个 32-bit 轮密钥字
    const Nk = 8, Nr = 14;
    const w = new Uint32Array(4 * (Nr + 1));
    for (let i = 0; i < Nk; i++) {
        w[i] = ((key[i * 4] << 24) | (key[i * 4 + 1] << 16) | (key[i * 4 + 2] << 8) | key[i * 4 + 3]) >>> 0;
    }
    let rcon = 1;
    for (let i = Nk; i < w.length; i++) {
        let temp = w[i - 1];
        if (i % Nk === 0) {
            temp = ((temp << 8) | (temp >>> 24)) >>> 0; // RotWord
            temp = subWord(temp);
            temp = (temp ^ (rcon << 24)) >>> 0;
            rcon = gfMul(rcon, 2);
        } else if (i % Nk === 4) {
            temp = subWord(temp);
        }
        w[i] = (w[i - Nk] ^ temp) >>> 0;
    }
    return w;
}

// 轮密钥按列放到 state 上：state[4c + r] ^= w[4*round + c] 的第 r 个字节
function addRoundKey(state, w, round) {
    for (let c = 0; c < 4; c++) {
        const word = w[round * 4 + c];
        state[4 * c] ^= (word >>> 24) & 0xff;
        state[4 * c + 1] ^= (word >>> 16) & 0xff;
        state[4 * c + 2] ^= (word >>> 8) & 0xff;
        state[4 * c + 3] ^= word & 0xff;
    }
}

function encryptBlock(w, input, out) {
    const state = new Uint8Array(16);
    for (let c = 0; c < 4; c++) {
        // 输入按列主序装入：第 4c+r 个字节就是 state[4c+r]
        state[4 * c] = input[4 * c];
        state[4 * c + 1] = input[4 * c + 1];
        state[4 * c + 2] = input[4 * c + 2];
        state[4 * c + 3] = input[4 * c + 3];
    }
    addRoundKey(state, w, 0);
    for (let round = 1; round < 14; round++) {
        subBytes(state);
        shiftRows(state);
        mixColumns(state);
        addRoundKey(state, w, round);
    }
    subBytes(state);
    shiftRows(state);
    addRoundKey(state, w, 14);
    out.set(state.subarray(0, 16));
}

function decryptBlock(w, input, out) {
    const state = new Uint8Array(16);
    for (let i = 0; i < 16; i++) state[i] = input[i];
    addRoundKey(state, w, 14);
    for (let round = 13; round > 0; round--) {
        invShiftRows(state);
        invSubBytes(state);
        addRoundKey(state, w, round);
        invMixColumns(state);
    }
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, w, 0);
    out.set(state.subarray(0, 16));
}

// PKCS#7
function pkcs7Pad(bytes) {
    const pad = 16 - (bytes.length % 16);
    const out = new Uint8Array(bytes.length + pad);
    out.set(bytes);
    out.fill(pad, bytes.length);
    return out;
}

function pkcs7Unpad(bytes) {
    if (!bytes.length || bytes.length % 16 !== 0) return null;
    const pad = bytes[bytes.length - 1];
    if (pad < 1 || pad > 16 || pad > bytes.length) return null;
    for (let i = bytes.length - pad; i < bytes.length; i++) {
        if (bytes[i] !== pad) return null;
    }
    return bytes.subarray(0, bytes.length - pad);
}

// ---------------------------------------------------------------- 密钥状态
let secretKey = sha256(encoder.encode(FALLBACK_SECRET));
let authKey = sha256(encoder.encode(FALLBACK_SECRET + ':auth-token'));
let expandedSecretKey = expandKey(secretKey);
let warningPrinted = false;

export function initCrypto(secret) {
    try {
        if (secret) {
            const secretStr = String(secret);
            secretKey = sha256(encoder.encode(secretStr));
            authKey = sha256(encoder.encode(secretStr + ':auth-token'));
            expandedSecretKey = expandKey(secretKey);
            return;
        }
    } catch (e) {
        console.error('Crypto Init Warning:', e);
    }

    if (!warningPrinted) {
        warningPrinted = true;
        console.warn('[Security] SESSION_SECRET 未配置或无效，正在使用内置回退密钥。请执行 `wrangler secret put SESSION_SECRET`。');
    }
}

// 随机字节只使用 CSPRNG。CBC 的 IV 不需要保密，但必须不可预测且不重复；
// Math.random 回退会把密文安全性降到普通伪随机数生成器的级别，因此直接失败。
function randomBytes(length) {
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
        throw new Error('当前运行环境缺少 Web Crypto 随机源');
    }
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

// =================================================================================
// 文件夹 ID 混淆：AES-256-CBC，输出 `<iv hex>:<cipher hex>`
// 与旧实现（node:crypto + Buffer）逐字节兼容，已部署实例的旧链接不会失效。
// =================================================================================
export function encrypt(text) {
    if (text === null || text === undefined) return null;

    try {
        const iv = randomBytes(IV_LENGTH);
        const plain = pkcs7Pad(encoder.encode(String(text)));
        const cipher = new Uint8Array(plain.length);

        // CBC：C_i = E(P_i XOR C_{i-1})
        let prev = iv;
        const block = new Uint8Array(16);
        for (let off = 0; off < plain.length; off += 16) {
            for (let i = 0; i < 16; i++) block[i] = plain[off + i] ^ prev[i];
            encryptBlock(expandedSecretKey, block, cipher.subarray(off, off + 16));
            prev = cipher.subarray(off, off + 16);
        }

        return toHex(iv) + ':' + toHex(cipher);
    } catch (e) {
        console.error('Encrypt error:', e);
        return null;
    }
}

export function decrypt(text) {
    if (!text) return null;

    try {
        const parts = String(text).split(':');
        if (parts.length !== 2) return null;

        const iv = fromHex(parts[0]);
        const cipher = fromHex(parts[1]);
        if (!iv || iv.length !== IV_LENGTH || !cipher || cipher.length === 0 || cipher.length % 16 !== 0) return null;

        const plain = new Uint8Array(cipher.length);
        const block = new Uint8Array(16);
        let prev = iv;
        for (let off = 0; off < cipher.length; off += 16) {
            decryptBlock(expandedSecretKey, cipher.subarray(off, off + 16), block);
            for (let i = 0; i < 16; i++) plain[off + i] = block[i] ^ prev[i];
            prev = cipher.subarray(off, off + 16);
        }

        const unpadded = pkcs7Unpad(plain);
        if (!unpadded) return null;
        return decoder.decode(unpadded);
    } catch (e) {
        // 解密失败返回 null，不抛出异常
        return null;
    }
}

// =================================================================================
// 解锁凭证（分享密码 / 文件夹密码 / 上传票据）
// 格式: <expireAtMs>.<base64url(HMAC-SHA256(scope:expireAtMs))>
// 说明：无状态、可校验过期时间、不可伪造；不依赖数据库。
// =================================================================================

function sign(scope, expiresAt) {
    return toBase64Url(hmacSha256(authKey, encoder.encode(`${scope}:${expiresAt}`)));
}

/**
 * 创建带签名的解锁凭证
 * @param {string} scope 作用域，例如 `folder:1:23` / `share:<token>`
 * @param {number} ttlMs 有效时长（毫秒）
 */
export function createSignedToken(scope, ttlMs = 3600 * 1000) {
    const expiresAt = Date.now() + Math.max(1000, Math.floor(ttlMs));
    return `${expiresAt}.${sign(scope, expiresAt)}`;
}

/**
 * 校验解锁凭证
 * @returns {boolean}
 */
export function verifySignedToken(scope, token) {
    if (!token || typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;

    const expiresAtStr = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    const expiresAt = Number(expiresAtStr);

    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
    // 防御异常超长凭证
    if (!signature || signature.length > 128) return false;

    const expected = sign(scope, expiresAt);
    // 定长比较，避免时序侧信道
    if (signature.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
}

// 仅供测试使用的内部原语（不参与业务逻辑）
export const __cryptoInternals = { sha256, hmacSha256, expandKey, encryptBlock, decryptBlock, toHex, fromHex };
