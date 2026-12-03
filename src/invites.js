// 邀请码注册
// - 管理员创建邀请码（可限制使用次数与有效期）
// - 注册时原子扣减使用次数，避免并发超发

const DAY = 24 * 60 * 60 * 1000;

function randomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆字符
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let out = '';
    for (const byte of bytes) out += alphabet[byte % alphabet.length];
    return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}

export function normalizeInviteCode(code) {
    return String(code || '').trim().toUpperCase();
}

export async function createInvite(db, { createdBy, maxUses = 1, expiresInDays = 7 }) {
    const uses = Number(maxUses);
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000) throw new Error('可用次数必须是 1-1000 的整数');
    const days = Number(expiresInDays);
    if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error('有效期必须是 0-365 天的整数');

    const code = randomCode();
    const expiresAt = days === 0 ? null : Date.now() + days * DAY;
    await db.run(
        `INSERT INTO invites (code, created_by, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)`,
        [code, createdBy, uses, expiresAt, Date.now()]
    );
    return { code, maxUses: uses, expiresAt };
}

export async function listInvites(db) {
    const rows = await db.all(
        `SELECT i.code, i.max_uses, i.used_count, i.expires_at, i.created_at, u.username AS created_by
         FROM invites i LEFT JOIN users u ON u.id = i.created_by
         ORDER BY i.created_at DESC`
    );
    const now = Date.now();
    return rows.map(row => ({
        code: row.code,
        maxUses: row.max_uses,
        usedCount: row.used_count || 0,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        createdBy: row.created_by,
        expired: !!(row.expires_at && now > row.expires_at),
        exhausted: (row.used_count || 0) >= row.max_uses
    }));
}

export async function revokeInvite(db, code) {
    const result = await db.run(`DELETE FROM invites WHERE code = ?`, [normalizeInviteCode(code)]);
    return (result?.meta?.changes || 0) > 0;
}

// 仅校验邀请码是否可用（不扣减）
export async function getValidInvite(db, code) {
    const invite = await db.get(`SELECT * FROM invites WHERE code = ?`, [normalizeInviteCode(code)]);
    if (!invite) return null;
    if (invite.expires_at && Date.now() > invite.expires_at) return null;
    if ((invite.used_count || 0) >= invite.max_uses) return null;
    return invite;
}

// 原子扣减：并发注册时不会超发
export async function consumeInvite(db, code) {
    const result = await db.run(
        `UPDATE invites SET used_count = used_count + 1
         WHERE code = ? AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?)`,
        [normalizeInviteCode(code), Date.now()]
    );
    return (result?.meta?.changes || 0) > 0;
}
