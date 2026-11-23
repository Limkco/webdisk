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
