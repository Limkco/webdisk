export const USER_PERMISSION_DEFINITIONS = Object.freeze([
    { key: 'viewHidden', label: '隐藏可见', description: '允许访问管理员隐藏的挂载目录。' },
    { key: 'passwordBypass', label: '无需密码访问', description: '允许访问设置了文件夹密码的目录及内容。' },
    { key: 'write', label: '写入内容', description: '创建目录、上传文件、在线修改或覆盖文件、从回收站还原项目、恢复历史版本、收藏项目及修改文件标签，以及设置或移除本人目录（包括挂载目录）的密码。' },
    { key: 'rename', label: '重命名', description: '重命名文件和文件夹。' },
    { key: 'move', label: '移动', description: '移动文件和文件夹。' },
    { key: 'copy', label: '复制', description: '允许通过 WebDAV COPY 方法复制文件。' },
    { key: 'delete', label: '删除', description: '移入回收站、永久删除、清空回收站及删除历史版本；移动或还原时覆盖已有项目也需要此权限。' },
    { key: 'storageRead', label: '存储源读取', description: '允许通过网页、API 或 WebDAV 客户端读取所有类型存储源中的文件。' },
    { key: 'storageManage', label: '存储源管理', description: '允许查看和管理所有类型的存储源配置；不会自动授予文件读写权限。' },
    { key: 'share', label: '分享', description: '创建分享链接；还需同时开启存储源读取权限。' }
]);

export const DEFAULT_USER_PERMISSIONS = Object.freeze(
    Object.fromEntries(USER_PERMISSION_DEFINITIONS.map(({ key }) => [key, key !== 'storageManage']))
);

export function normalizeUserPermissions(value) {
    let permissions = value;
    if (typeof permissions === 'string') {
        try {
            permissions = JSON.parse(permissions);
        } catch (e) {
            permissions = null;
        }
    }

    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
        return { ...DEFAULT_USER_PERMISSIONS };
    }

    return Object.fromEntries(USER_PERMISSION_DEFINITIONS.map(({ key }) => [
        key,
        Object.prototype.hasOwnProperty.call(permissions, key)
            ? permissions[key] === true
            : DEFAULT_USER_PERMISSIONS[key]
    ]));
}

export function hasUserPermission(user, permission) {
    if (!user) return false;
    if (user.isAdmin === true || user.is_admin === true || Number(user.is_admin) === 1) return true;
    return normalizeUserPermissions(user.permissions)[permission] === true;
}
