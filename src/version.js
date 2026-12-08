// 部署版本号：修改它会触发一次数据库自动迁移（建表 / 补列 / 建索引）。
// 注意：此常量必须放在独立模块里。
// 之前它直接 `export` 在 src/worker.js 中，esbuild 打包后 public/_worker.js 会带上
// `export { DEPLOY_VERSION, default }`，而 Cloudflare 要求入口的每个命名导出都是
// handler（函数或 ExportedHandler），否则运行时直接启动失败：
//   Incorrect type for map entry 'DEPLOY_VERSION': the provided value is not of type
//   'function or ExportedHandler'
export const DEPLOY_VERSION = 'v1.2.0_20261203_tier12_features';
