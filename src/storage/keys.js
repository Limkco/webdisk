// 生成与展示文件名解耦的存储对象 Key。
// 旧实现直接使用 fileName 作为 Key，重命名后再上传同名文件会覆盖旧对象，
// 导致数据库中“改名后的文件”指向新内容。改用随机 Key 后：
// - 重命名只改数据库，不触碰存储对象
// - 同名上传不会互相覆盖
// - 不再需要担心路径分隔符 / 特殊字符 / 路径穿越
export function buildObjectKey(userId, folderId, fileName) {
    const match = String(fileName || '').match(/(\.[A-Za-z0-9]{1,10})$/);
    const ext = match ? match[1].toLowerCase() : '';
    const random = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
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
        // `..` 与 URL 编码的变体都要拒绝：有些服务端会先解码再归一化
        if (seg === '..' || /^(%2e){2}$/i.test(seg) || /^\.%2e$/i.test(seg) || /^%2e\.$/i.test(seg)) {
            return null;
        }
        segments.push(seg);
    }
    return '/' + segments.join('/');
}

/**
 * 把（可能是历史脏数据的）路径安全地变成存储层可用的相对 key。
 *
 * 存储适配器（WebDAV / S3）拿到的是已经去掉前导 `/` 的 key，
 * 直接拼进请求地址就会让 `../../../etc` 逃出源目录。历史版本允许把这种
 * 路径写进 `folders.mount_path`，所以凡是要交给存储层的路径都先过这里：
 * 含 `..` 的段一律丢弃，效果是回落到该源自己的目录，绝不越界。
 *
 * @returns {string} 相对 key（可能为空字符串，表示源根目录）
 */
export function toSafeStorageKey(input) {
    const normalized = normalizeMountPath(input);
    if (normalized === null) {
        // 脏数据：退回源根，而不是把 `..` 传下去
        return '';
    }
    return normalized.replace(/^\/+/, '');
}
