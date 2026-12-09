## ☁️ 部署：一条命令零配置（推荐）

Cloudflare 控制台的「拖拽上传」**只能上传文件**，没法顺带创建并绑定 D1/KV，
所以纯网页拖拽必然停在“缺少 D1 数据库绑定”这一步。想真正“零配置启动”，用仓库自带的脚本，
它把创建资源、上传、写绑定全部自动化（兼容性标志也不需要了，见下节）：

```bash
export CLOUDFLARE_API_TOKEN=...     # 权限：Pages:Edit、Workers KV Storage:Edit、D1:Edit
export CLOUDFLARE_ACCOUNT_ID=...
npm run deploy:pages                # = node scripts/deploy-pages.mjs
```

脚本会依次：

1. `npm run build`（生成 `public/_worker.js`）
2. 确保 Pages 项目存在（不存在就创建）
3. **自动创建（或复用）KV `CONFIG_KV` 与 D1 `netfile-db`，并把 ID 回写进 `wrangler.jsonc`**
4. `wrangler pages deploy public` —— Cloudflare 读取 `wrangler.jsonc` 应用绑定
5. 再用 Pages API 显式写一次绑定作为兜底（兼容“配置晚于部署生效”的情况）

> **仓库里不写任何账号 ID**：`wrangler.jsonc` 的 `kv_namespaces` / `d1_databases` 只有 `binding` 和
> `database_name`。任何人 clone 下来配好 token 直接 `npm run deploy:pages` 就能部署到自己的账号，
> 不会连到别人的数据库。脚本跑完会就地回写 ID（`.gitignore` 之外，可提交也可丢弃）。

可选环境变量：`CF_PROJECT_NAME`（项目名，默认取配置里的 `name`）、`CF_KV_NAME`、`CF_D1_NAME`、
`CF_BRANCH`（默认 `main`）、`SESSION_SECRET`（不设也行）。

部署完成后直接打开 `https://<项目名>.pages.dev/`：没初始化时会自动跳到 `/setup`，
点一下按钮就创建好管理员（表结构由 `/setup` 自动建，**不需要迁移命令、不需要环境变量**），
页面会显示一次性的 admin 密码，登录即可用。

### 完全不设任何变量也不影响启动

| 变量 | 不设置时的行为 |
| --- | --- |
| `SESSION_SECRET` | 首次请求自动生成 24 字节随机密钥并存入 `CONFIG_KV`（跨 isolate 复用，重启不失效）。想自己掌控密钥时再用 `wrangler pages secret put SESSION_SECRET` 覆盖。 |
| `INITIAL_ADMIN_PASSWORD` | `/setup` 随机生成 16 位密码并显示在页面上，“重置初始密码”可再生成一个。 |
| `SETUP_TOKEN` | 不设置时 `/setup` 只对“尚未初始化”的实例有效；已初始化后重置密码需要它或当前 admin 密码（见下文）。 |

### 为什么不再需要 `nodejs_compat`

旧实现依赖三个 Node 内建模块，所以必须打开 `nodejs_compat`：

| 旧依赖 | 现在 |
| --- | --- |
| `node:crypto` 的 `createCipheriv` / `createHmac` / `randomBytes` | `src/crypto.js` 改为 Web Crypto（`crypto.getRandomValues`）+ 纯 JS 的 AES-256-CBC / HMAC-SHA256 / SHA-256 实现（已用 FIPS-197 与 RFC 向量对照验证） |
| `node:buffer` 的 `Buffer` | 改为 `Uint8Array` / `TextEncoder` / `TextDecoder` |
| `node:path` 的 `path.basename` | 改为字符串切片（只在导入外部存储文件时用到） |
| `bcryptjs` 内部的 `require("crypto").randomBytes` | 通过 `bcrypt.setRandomFallback` 指向 `crypto.getRandomValues`（`src/bcrypt-random.js`） |

结果是打包产物里 `node:` 引用为 0，部署时**不需要任何兼容性标志**。
`tests/crypto-webcrypto.test.mjs` 会用 `node:crypto` 作为对照实现，保证
“旧密文能解、新密文 Node 能解、签名互通”，升级不会让已发出的链接失效。

### 忘记密码 / 重置

* 已登录：个人设置或管理后台改密码。
* 忘记密码：访问 `/setup` 页面里的「忘了 admin 密码？点这里重置」，输入**当前密码**
  或部署时设置的 `SETUP_TOKEN`，即可重置（不需要登录）。
* 两者都没有时：在 D1 控制台执行 `DELETE FROM auth_tokens` 清会话，或直接改
  `users.password`（bcrypt 哈希）。
* 没有任何凭据时 `POST /setup` 不会重置密码——否则任何人都能接管实例。

### 为什么不能“拖个 zip 就完事”

| 需要的东西 | 网页拖拽能做到吗 | 自动化方式 |
| --- | --- | --- |
| 上传 `public/`（含 `_worker.js`） | ✅ 可以 | `wrangler pages deploy public` |
| D1 `DB` / KV `CONFIG_KV` 绑定 | ❌ 没有入口 | `npm run deploy:pages` 通过 API 写入（资源也会自动创建） |
| `SESSION_SECRET` | ❌ | 不需要，worker 自动生成并持久化到 KV |
| `nodejs_compat` 兼容性标志 | — | **已不再需要**，代码是纯 Web Crypto 实现 |

如果坚持用网页拖拽：先创建 KV 和 D1，上传后再到 **Settings → Functions** 手动加两个绑定
并重新部署一次（旧流程见下节）。

### GitHub Actions 一键部署

仓库的 **Build & Deploy** 工作流支持 `workflow_dispatch` 选择 `deploy_target`：

* `build-only`（默认）：只构建并产出 `webdisk-pages.zip`（`compression-level: 0`，单层，可直接拖进 Pages）。
* `pages`：自动创建/复用 D1 + KV、回写 `wrangler.jsonc` 并部署 Pages。

需要仓库 secrets：`CLOUDFLARE_API_TOKEN`（Pages:Edit + Workers KV Storage:Edit + D1:Edit）、
`CLOUDFLARE_ACCOUNT_ID`；可选 vars：`CLOUDFLARE_PAGES_PROJECT`。

### 备选：纯手动

1. 在 **Workers & Pages → KV** 创建命名空间（如 `CONFIG_KV`）、在 **D1** 创建数据库（如 `netfile-db`）。
2. **Create application → Pages → Upload assets**，把构建产物（`public/`，含 `_worker.js`）拖进去部署。
3. **Settings → Functions**：加 KV 绑定 `CONFIG_KV`、D1 绑定 `DB`（变量名必须完全一致）。
   *不需要再加 `nodejs_compat`。*
4. 重新部署一次让配置生效，然后访问 `https://<项目>.pages.dev/setup`。
5. 可选变量：`SETUP_TOKEN`、`INITIAL_ADMIN_PASSWORD`、`ALLOW_REGISTRATION`、`TRASH_RETENTION_DAYS`、
   `TG_BOT_TOKEN` / `TG_CHAT_ID`。

> `wrangler.jsonc` 里带着 `pages_build_output_dir`，Cloudflare 会把它当作 Pages 项目的配置来源；
> 用 GitHub 集成 / wrangler 部署时，绑定会直接来自这个文件，dashboard 里对应字段变为只读。

### 开始使用
初始化完成后访问首页 `/` 登录即可。
* **账号**: `admin`
* **密码**: 初始化时设置/生成的密码
* *请登录后立即修改密码。*

> 匿名注册默认关闭。需要开放时设置 `ALLOW_REGISTRATION=true`，或由管理员在后台添加用户。
> 也可以保持关闭、在后台「邀请码」里生成邀请码（形如 `XXXX-XXXX-XXXX`，可限制使用次数与有效期），把邀请码发给对方在注册页填写即可。

### 定时清理
Pages Functions 不支持 `scheduled` 事件，因此应用会在请求路径上执行“每天最多一次”的兜底清理（过期会话、回收站超过保留期的内容）；管理员也可以调用 `POST /api/admin/maintenance` 手动触发。若以 Worker + Cron Trigger 方式部署，`scheduled` 处理器同样会工作。
### 重置账户密码
执行 SQL 语句
登陆 Cloudflare Dashboard，进入 D1 数据库 Console 控制台，执行以下 SQL   
```bash
UPDATE users SET password = '$2a$10$KgtZ.y6HUmQBTRUA0FVKqO5s0esptlR5HupHYvgh.H.g7gpDkPDl.' WHERE username = 'admin'
```  
可将密码重置为账号 admin / 密码 admin

### 重置加密文件夹密码
执行 SQL 语句
登陆 Cloudflare Dashboard，进入 D1 数据库 Console 控制台，执行以下 SQL   
```bash
SELECT id, name, user_id FROM folders WHERE name = '你的加密文件夹名称'
```
获得文件夹ID   
```bash
UPDATE folders SET password = NULL WHERE id = 文件夹ID
```   
可清除密码

### 功能速览

**传输与预览**
* 断点续传 / 拖动进度条：下载与预览支持 `Range`（HTTP 206）。
* 上传：最多 3 个并发，5xx / 429 / 408 / 网络错误自动重试 2 次；大于 4 MB 的文件优先走预签名直传（仅 S3），失败时回退到服务端中转（单文件上限 95 MB）。
* 缩略图：图片在文件列表中直接显示缩略图。
* 在线预览：代码高亮（highlight.js）、Markdown（marked + DOMPurify）、图片、音视频、PDF；文本编辑器支持 `Ctrl+S` 保存并保留历史版本。

**分享**
* 同一文件 / 文件夹可创建多条分享链接，每条可单独设置密码、有效期、下载次数上限，并生成二维码。
* 公开分享页支持文件夹浏览、预览与打包下载；管理入口：`/shares`。
* 纯文本文件（`text/*`）的分享链接 `/share/view/file/<token>` 直接返回原文（`text/plain`），可直接当作订阅链接拉取；带密码的链接需先在页面上解锁。

**WebDAV**
* 挂载地址：`https://你的域名/dav/`，使用网盘的用户名和密码进行 Basic 认证。
* 支持 `PROPFIND / GET / HEAD / PUT / MKCOL / DELETE / MOVE / COPY / OPTIONS`；删除进入回收站，不保留历史版本；单次上传上限 95 MB。
* 注意：WebDAV 客户端无法输入 TOTP 验证码，因此 `/dav` 只校验用户名和密码，**不校验两步验证**。开启 2FA 的账号仍可用主密码挂载，等同于该入口只受密码保护；对安全性要求高时请使用足够强的主密码，或在不需要挂载时关闭 WebDAV 入口。

**文件管理**
* 收藏、标签、最近打开、批量重命名（前后缀 / 查找替换 / 序号）、Shift 范围选择、`Ctrl+A` / `Delete` / `F2` / `Esc` 快捷键。
* “最近”视图记录的是：**预览、下载、S3 直链下载、在线编辑器打开**（WebDAV 挂载的读取不计），按最后访问时间倒序；
  拖动进度条这类 Range 分段请求不计，从编辑器保存也不会把文件顶到最前（只有真正“打开/下载”才算一次访问）。
* 历史版本：覆盖上传或在线保存时自动归档，最多保留最近 10 个，可下载、恢复或删除。

**账号与安全**
* 两步验证（TOTP）与备份码、登录会话管理（查看 / 踢出其他设备）、操作记录、用量统计。
* 管理员后台：存储连接测试、存储对账（找出丢失对象与孤儿对象）、邀请码、用量与审计、强制下线、用户存储模式切换（S3 / WebDAV / Telegram / R2）。

**本地测试**
* `npm test`：后端接口测试（`tests/*.test.mjs`）与前端页面冒烟测试（`tests/frontend/*.test.mjs`，基于 jsdom）。

## 🧪 本地验证零配置流程

```bash
npm run build
npx wrangler pages dev public            # 绑定来自 wrangler.jsonc，无需兼容性标志
# 不设 SESSION_SECRET：访问 http://localhost:8788/ 会自动跳到 /setup
```

`wrangler pages dev` 使用本地模拟的 D1/KV，数据和线上无关，可以放心反复清库重试。

> 自动化回归：
> * `tests/zero-config-bootstrap.test.mjs`：自动生成会话密钥、未初始化自动跳转 `/setup`、一次 POST 建好管理员、重置需要凭据。
> * `tests/crypto-webcrypto.test.mjs`：AES-256 / SHA-256 标准向量，以及和 `node:crypto` 的密文、签名互通（保证升级不破坏旧链接）。
