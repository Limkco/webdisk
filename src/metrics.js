// 用量统计：按天聚合上传 / 下载 / 分享下载次数与字节数
// 统计属于“尽力而为”，任何失败都不应影响主流程。

export function todayKey(time = Date.now()) {
    return new Date(time).toISOString().slice(0, 10);
}

export async function recordMetric(db, userId, metric, { count = 1, bytes = 0 } = {}) {
    if (!db || !userId || !metric) return;
    try {
        await db.run(
            `INSERT INTO metrics_daily (day, user_id, metric, count, bytes) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(day, user_id, metric) DO UPDATE SET count = count + excluded.count, bytes = bytes + excluded.bytes`,
            [todayKey(), userId, metric, count, bytes]
        );
    } catch (e) {
        console.warn('用量统计写入失败:', e.message);
    }
}

// 返回最近 days 天的数据；userId 为空时统计全部用户
export async function getMetrics(db, { userId = null, days = 30 } = {}) {
    const safeDays = Math.max(1, Math.min(Number(days) || 30, 365));
    const since = todayKey(Date.now() - (safeDays - 1) * 24 * 60 * 60 * 1000);

    const params = [since];
    let userFilter = '';
    if (userId !== null && userId !== undefined) {
        userFilter = 'AND user_id = ?';
        params.push(userId);
    }

    const rows = await db.all(
        `SELECT day, metric, SUM(count) AS count, SUM(bytes) AS bytes
         FROM metrics_daily
         WHERE day >= ? ${userFilter}
         GROUP BY day, metric
         ORDER BY day ASC`,
        params
    );

    // 补齐缺失的日期，前端画图时不必再处理空洞
    const byDay = new Map();
    for (let i = safeDays - 1; i >= 0; i--) {
        const day = todayKey(Date.now() - i * 24 * 60 * 60 * 1000);
        byDay.set(day, { day, upload: 0, uploadBytes: 0, download: 0, downloadBytes: 0, shareDownload: 0 });
    }
    for (const row of rows) {
        const entry = byDay.get(row.day);
        if (!entry) continue;
        if (row.metric === 'upload') {
            entry.upload = Number(row.count) || 0;
            entry.uploadBytes = Number(row.bytes) || 0;
        } else if (row.metric === 'download') {
            entry.download = Number(row.count) || 0;
            entry.downloadBytes = Number(row.bytes) || 0;
        } else if (row.metric === 'share_download') {
            entry.shareDownload = Number(row.count) || 0;
        }
    }
    return Array.from(byDay.values());
}

export async function cleanupMetrics(db, retentionDays = 90) {
    const cutoff = todayKey(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const result = await db.run(`DELETE FROM metrics_daily WHERE day < ?`, [cutoff]);
    return result?.meta?.changes || 0;
}
