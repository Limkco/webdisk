// 审计日志：记录登录、分享、删除、管理操作等关键事件
// 写入失败绝不能影响主流程，因此内部吞掉异常。

export async function logAudit(db, { userId = null, action, target = null, detail = null, ip = null } = {}) {
    if (!db || !action) return;
    try {
        await db.run(
            `INSERT INTO audit_logs (user_id, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
            [userId, String(action), target == null ? null : String(target), detail == null ? null : String(detail), ip, Date.now()]
        );
    } catch (e) {
        console.warn('审计日志写入失败:', e.message);
    }
}

export async function listAuditLogs(db, { userId = null, limit = 100, before = null } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
    const params = [];
    const conditions = [];

    if (userId !== null && userId !== undefined) {
        conditions.push('a.user_id = ?');
        params.push(userId);
    }
    if (before) {
        conditions.push('a.created_at < ?');
        params.push(Number(before));
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(safeLimit);

    return await db.all(
        `SELECT a.id, a.user_id, u.username, a.action, a.target, a.detail, a.ip, a.created_at
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ${where}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ?`,
        params
    );
}

export async function cleanupAuditLogs(db, retentionDays = 90) {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const result = await db.run(`DELETE FROM audit_logs WHERE created_at < ?`, [cutoff]);
    return result?.meta?.changes || 0;
}
