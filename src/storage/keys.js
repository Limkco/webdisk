// 生成与展示文件名解耦的存储对象 Key。
// 旧实现直接使用 fileName 作为 Key，重命名后再上传同名文件会覆盖旧对象，
// 导致数据库中“改名后的文件”指向新内容。改用随机 Key 后：
// - 重命名只改数据库，不触碰存储对象
// - 同名上传不会互相覆盖
// - 不再需要担心路径分隔符 / 特殊字符 / 路径穿越
export function buildObjectKey(userId, folderId, fileName) {
    const match = String(fileName || '').match(/(\.[A-Za-z0-9]{1,10})$/);
    const ext = match ? match[1].toLowerCase() : '';
    let random;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        random = crypto.randomUUID();
    } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        random = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    } else {
        // Object keys must remain unpredictable and collision-resistant. Do not silently fall
        // back to Math.random if Web Crypto is unavailable.
        throw new Error('当前运行环境缺少 Web Crypto 随机源');
    }
    return `${userId}/${folderId}/${random}${ext}`;
}

/**
 * 归一化「存储源内的挂载路径」。
 *
 * 为什么必须做：`mount_path` 会作为前缀拼到 WebDAV / S3 的请求地址上，
 * 若直接放过 `..`，`/../../etc` 会在服务端被归一化成 `/etc`，
 * 也就是挂载点逃出了这个源授权的目录范围（越权读取）。
 *
 * 规则：
 * - 统一用 `/` 开头、去掉结尾多余的 `/`
 * - 逐段处理，`..` 一律拒绝（不做“弹栈”，因为静默改写会让用户以为挂到了别的目录）
 * - 空段（重复斜杠）与 `.` 段丢弃
 *
 * @returns {string|null} 归一化后的绝对路径；含 `..` 或不是字符串时返回 null
 */
function containsTraversalSegment(segment) {
    // URL layers may decode a path more than once (for example a reverse proxy followed by
    // a WebDAV server). Inspect a bounded chain of percent-decoded forms so encoded slashes,
    // backslashes, and double-encoded dots cannot turn into a `..` path segment downstream.
    let candidate = segment;
    for (let depth = 0; depth < 8; depth++) {
        if (candidate.includes('\0')) return true;
        const pathLike = candidate.replace(/\\/g, '/');
        if (pathLike.split('/').some(part => part.trim() === '..')) return true;
        if (!candidate.includes('%')) return false;
        let decoded;
        try {
            decoded = decodeURIComponent(candidate);
        } catch (e) {
            // Malformed escapes remain literal text when URL-encoded by the adapters.
            return false;
        }
        if (decoded === candidate) return false;
        candidate = decoded;
    }
    const finalPath = candidate.replace(/\\/g, '/');
    // If another valid percent-encoded layer remains after the bounded decode chain,
    // reject instead of letting a deeper-decoding proxy/server reveal `..` downstream.
    return /%[0-9a-f]{2}/i.test(candidate)
        || finalPath.split('/').some(part => part.trim() === '..')
        || finalPath.includes('\0');
}

export function normalizeMountPath(input) {
    if (typeof input !== 'string') return null;
    let value = input.trim();
    if (!value) return '/';
    // 反斜杠归一化，避免 Windows 风格分隔符绕过下面的检查
    value = value.replace(/\\/g, '/');
    if (value.includes('\0')) return null;

    const segments = [];
    for (const raw of value.split('/')) {
        const seg = raw.trim();
        if (!seg || seg === '.') continue;
        // Reject literal, encoded, and multiply encoded traversal before an adapter constructs a URL.
        if (containsTraversalSegment(seg)) return null;
        segments.push(seg);
    }
    return '/' + segments.join('/');
}

/**
 * 把路径安全地变成存储层可用的相对 key。
 *
 * 存储适配器（WebDAV / S3）拿到的是已经去掉前导 `/` 的 key。
 * `..` 段和编码后的路径穿越必须显式失败，绝不能映射为源根目录：空字符串是
 * 一个合法的根前缀，若把无效路径也折叠成空字符串，就会把局部读取扩大成整源扫描。
 *
 * @returns {string|null} 相对 key（空字符串表示合法的源根目录；null 表示无效路径）
 */
export function toSafeStorageKey(input) {
    const normalized = normalizeMountPath(input);
    if (normalized === null) return null;
    return normalized.replace(/^\/+/, '');
}
