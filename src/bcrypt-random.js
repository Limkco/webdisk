import bcrypt from 'bcryptjs';

// =================================================================================
// bcryptjs 的随机源
// ---------------------------------------------------------------------------------
// bcryptjs 内部按顺序尝试：
//   1. `require("crypto").randomBytes`      —— 需要 nodejs_compat
//   2. `self.crypto.getRandomValues`        —— Workers 里 `self` 不一定存在
//   3. 自定义 fallback
// 这里显式设置 fallback 为 Web Crypto（crypto.getRandomValues），
// 于是打包产物不再依赖 node:crypto，部署时也就不需要 nodejs_compat 标志。
// =================================================================================
if (typeof bcrypt.setRandomFallback === 'function') {
    bcrypt.setRandomFallback((length) => {
        const bytes = new Uint8Array(length);
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            crypto.getRandomValues(bytes);
            return Array.from(bytes);
        }
        throw new Error('当前运行环境缺少 Web Crypto 随机源');
    });
}

export default bcrypt;
