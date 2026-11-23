import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

// =================================================================================
// 说明
// - SECRET_KEY 仅用于“文件夹 ID 混淆”（不是数据加密）
// - AUTH_KEY 用于给解锁凭证（分享密码/文件夹密码）做 HMAC 签名
// - 若未配置 SESSION_SECRET，会回退到内置密钥并打印警告（部署时必须配置）
// =================================================================================

const FALLBACK_SECRET = 'default-fallback-key-2024-secure';
const IV_LENGTH = 16;

let SECRET_KEY = crypto.createHash('sha256').update(FALLBACK_SECRET).digest();
let AUTH_KEY = crypto.createHash('sha256').update(FALLBACK_SECRET + ':auth-token').digest();
let warningPrinted = false;

export function initCrypto(secret) {
    try {
        if (secret) {
            const secretStr = String(secret);
            SECRET_KEY = crypto.createHash('sha256').update(secretStr).digest();
            AUTH_KEY = crypto.createHash('sha256').update(secretStr + ':auth-token').digest();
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

export function encrypt(text) {
    if (text === null || text === undefined) return null;

    try {
        const iv = crypto.randomBytes(IV_LENGTH);
        const cipher = crypto.createCipheriv('aes-256-cbc', SECRET_KEY, iv);

        const inputBuffer = Buffer.from(String(text));

        let encrypted = cipher.update(inputBuffer);
        encrypted = Buffer.concat([encrypted, cipher.final()]);

        return iv.toString('hex') + ':' + encrypted.toString('hex');
    } catch (e) {
        console.error('Encrypt error:', e);
        return null;
    }
}

export function decrypt(text) {
    if (!text) return null;

    try {
        const textParts = text.split(':');
        if (textParts.length !== 2) return null;

        const iv = Buffer.from(textParts.shift(), 'hex');
        const encryptedText = Buffer.from(textParts.join(':'), 'hex');

        const decipher = crypto.createDecipheriv('aes-256-cbc', SECRET_KEY, iv);

        let decrypted = decipher.update(encryptedText);
        decrypted = Buffer.concat([decrypted, decipher.final()]);

        return decrypted.toString();
    } catch (e) {
        // 解密失败返回 null，不抛出异常
        return null;
    }
}

// =================================================================================
// 解锁凭证（分享密码 / 文件夹密码）
// 格式: <expireAtMs>.<base64url(HMAC-SHA256(scope:expireAtMs))>
// 说明：无状态、可校验过期时间、不可伪造；不依赖数据库。
// =================================================================================

function sign(scope, expiresAt) {
    return crypto
        .createHmac('sha256', AUTH_KEY)
        .update(`${scope}:${expiresAt}`)
        .digest('base64url');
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
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(a, b);
    } catch (e) {
        return false;
    }
}
