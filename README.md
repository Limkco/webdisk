## 🖥️ Node.js 自托管部署

项目也可直接由 Node.js HTTP 服务器运行，不需要 Cloudflare Workers/Pages 运行时。

### 无 root 的 PaaS / 容器部署（不需要 systemd）

这是无 root、无需 systemd 的 PaaS 安装方式；不要使用 `sudo` 或 `install-node.sh`。在要安装应用的目录运行这一条命令：

```bash
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Limkco/webdisk/main/scripts/install-paas.sh | bash'
```

程序会直接安装在当前目录，不新建 `webdisk` 子目录。数据库和文件数据放在程序目录的 `data/` 下：`data/webdisk.sqlite` 和 `data/storage/`。每次安装前会清理旧 npm 缓存和安装临时文件，不会删除 `data/`、应用日志或其他业务文件。安装完成后，把安装器打印的启动命令复制到 PaaS 面板即可；首次启动后访问 `/setup` 创建管理员。

**更新代码：**先在 PaaS 面板停止应用，再回到原安装目录重复运行同一条一键命令；脚本会从 GitHub `main` 下载并更新 Webdisk 源码。写入前，安装器会完整逐项显示程序文件和外置静态资源的目标路径，并标明“安装”或“覆盖”；若会覆盖已有文件，必须在交互终端输入 `yes` 才会继续。没有交互终端时，先检查输出清单，再用 `INSTALL_OVERWRITE=true bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Limkco/webdisk/main/scripts/install-paas.sh | bash'` 这条单次命令显式确认覆盖。数据库、文件数据、日志、已有 `.gitignore`、现有 Webdisk 启动脚本中的路径/端口配置，以及不与新源码同名的自定义文件会保留；`node_modules` 和依赖锁文件由 `npm install` 管理，清单会显示这些受影响路径。依赖目录内部由 npm 批量管理，不会逐个展开所有包内文件；npm 会输出依赖安装统计。与 Webdisk 源码同名的文件会更新，因此请先备份自行修改过的程序代码。脚本完成后，在 PaaS 面板重新启动应用以加载新代码。

当前目录需可写且持久化；否则平台重建时数据可能丢失。安装到非空的其他应用目录时，安装器会逐项列出将新增、覆盖的文件，确认后才覆盖；已有 `.gitignore`、数据目录、日志会按保留规则处理。PaaS 建议提供 Node.js 22.13+ 和 npm 7+；不满足时脚本会尝试安装用户级 Node.js。仅支持 glibc Linux。旧版默认数据目录 `$HOME/.local/share/webdisk` 不会自动迁移，升级前请先备份旧数据。

### Linux systemd 一键安装（需要 root）

仅适用于已启用 systemd 且拥有 root 权限的 Linux 服务器（x86_64、ARM64 或 ARMv7）。脚本会安装 Node.js 22 最新维护版、应用生产依赖，并创建以非 root 用户运行的 systemd 服务；数据保存在 `/var/lib/webdisk`，不会放在程序目录中。**PaaS 或没有 root/systemd 权限时，请使用上面的 `install-paas.sh` 命令，不要运行本节的 `install-node.sh`。**

```bash
sudo bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Limkco/webdisk/main/scripts/install-node.sh | bash'
```

安装完成后打开 `http://<服务器 IP>:8100/setup` 创建管理员。脚本不会修改防火墙；直接访问时请自行开放 TCP 8100，或在前面配置 HTTPS 反向代理。安装脚本会从 GitHub 下载源码、从 Node.js 官方站点下载运行时，并通过 SHA-256 校验 Node.js 安装包。已克隆仓库时，也可以直接运行 `sudo bash scripts/install-node.sh`；上面的远程命令使用 GitHub `main` 分支版本。

```bash
sudo systemctl status webdisk          # 查看状态
sudo journalctl -u webdisk -f          # 查看实时日志
sudo systemctl restart webdisk         # 重启
sudo nano /etc/webdisk/webdisk.env     # 修改端口、存储路径、SETUP_TOKEN 或反向代理设置；修改后需重启
```

安装脚本位于 `scripts/install-node.sh`。已有 Webdisk 源码目录会被保留并复用；非空的其他目录、已有 systemd 服务或配置文件不会被覆盖。如需自定义路径/端口，可在运行时传入 `INSTALL_DIR`、`NODE_DATA_DIR`、`NODE_STORAGE_ROOT`、`NODE_DB_PATH`、`HOST`、`PORT` 等变量，例如：

```bash
sudo env PORT=8181 INSTALL_DIR=/srv/webdisk NODE_DATA_DIR=/srv/webdisk-data \
  bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Limkco/webdisk/main/scripts/install-node.sh | bash'
```

安装器要求 systemd、curl、tar 和 SHA-256 工具，且服务器可访问 GitHub、Node.js 官方站点及 npm registry。

### 手动启动

普通 Node.js 服务可用下面的命令安装并启动（将 `xxxxxxxxx` 替换为自己生成的长随机值）：

```bash
npm install
SETUP_TOKEN=xxxxxxxxx NODE_TRUST_PROXY=true npm start
```

`NODE_TRUST_PROXY=true` 仅适用于部署在**可信 HTTPS 反向代理**后的服务；代理必须覆盖客户端传入的 `X-Forwarded-Proto`、`X-Forwarded-Host` 和 `X-Forwarded-For`。如果服务直接对外提供或无法确认代理可信，请省略此变量，使用默认值 `false`。设置 `SETUP_TOKEN` 后，访问 `/setup` 初始化或重置密码时都必须提供该 token；请妥善保存，不要提交到代码仓库。PaaS 部署请在平台环境变量面板中设置这些值，并继续使用安装器打印的启动命令；systemd 部署请将变量写入 `/etc/webdisk/webdisk.env` 并重启服务。仅在 SSH shell 临时 `export` 不会更改已运行服务的环境。

Node 运行时要求 **Node.js 22.13 或更新版本**（使用内置 `node:sqlite`）。默认监听 `0.0.0.0:8100`；首次打开站点会进入 `/setup` 初始化。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` / `PORT` | `0.0.0.0` / `8100` | HTTP 监听地址和端口 |
| `NODE_DATA_DIR` | `./data` | 持久化数据目录 |
| `NODE_DB_PATH` | `NODE_DATA_DIR/webdisk.sqlite` | SQLite 数据库文件路径 |
| `NODE_STORAGE_ROOT` | `NODE_DATA_DIR/storage` | 本地文件系统存储源的受限根目录 |
| `NODE_ASSETS_DIR` | `./public` | 前端静态资源目录 |
| `SESSION_SECRET` | 自动生成并保存到本地 KV | 建议自行设置并妥善备份 |
| `SETUP_TOKEN` | 未设置 | 保护 `/setup` 初始化，并可用于后续重置管理员密码；设置后必须在 `/setup` 提供该 token |
| `NODE_SCHEDULE_INTERVAL_MS` | `3600000` | Worker 定时维护的检查间隔；设为 `0` 或 `off` 可关闭 |
| `NODE_TRUST_PROXY` | `false` | 仅在受信任的反向代理后设为 `true`，以读取转发的协议、主机和客户端 IP；代理必须覆盖客户端传入的转发头，尤其是 `X-Forwarded-For` |

Node 模式将 D1 数据保存在 SQLite 文件中，`CONFIG_KV` 也存于同一数据库；请持久化并备份 `data/`（或你配置的数据库路径）。SQLite 使用 WAL；复制数据库文件做离线备份前请先停止服务，或使用管理后台的系统备份。单机部署可直接使用，**不要让多个 Node 进程同时写同一个数据库文件**。本地存储源也仅在普通 Node.js 自托管中提供：它只能读写 `NODE_STORAGE_ROOT` 下的文件（默认 `./data/storage`）；每个新源默认使用自动隔离的子目录，也可在管理界面填写该根目录下的相对路径。绝对路径、`..` 路径和源目录内部的符号链接都会被拒绝。删除本地存储源配置不会删除其实际文件；请单独备份本地存储目录。Cloudflare Workers/Pages 无法访问主机文件系统；Cloudflare R2 绑定仅适用于 Cloudflare，自托管也可选择 S3、WebDAV 或 Telegram 等外部存储。当前没有自动把 Cloudflare D1/KV 数据迁移到本地 SQLite 的工具，迁移已有实例前请先另行导出并验证备份。

`npm start`（或 `npm run start:node`）启动普通 Node HTTP 服务，要求 Node.js 22.13+，不需要 Wrangler 或构建用的开发依赖。`npm run dev` / `npm run start:pages` 仅用于本地 Wrangler Pages 开发，需要安装开发依赖；它不是 PaaS 生产启动命令。PaaS 部署请使用安装器打印的 `start-webdisk.sh` 启动路径，Cloudflare 部署命令不变。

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
点一下「创建管理员并显示密码」就建好（表结构由 `/setup` 自动建，**不需要迁移命令、不需要环境变量**），
页面上会显示 16 位随机密码，登录即可用。

### 初始管理员密码是怎么回事

**没有默认密码**（代码里没有硬编码口令）。`/setup` 现在是「无副作用」的：

* **GET**（随便打开/刷新/被链接预览或扫描器访问）只显示表单，**不会创建账号**——
  不会出现「不知道谁先访问了一次，密码被消耗掉」的情况。
* **POST**（点按钮）才会建号并给出密码；表单里填了就用你填的。
* 想自己指定：部署时设 `INITIAL_ADMIN_PASSWORD`，优先级最高。

**忘了密码不用慌**：访问 `/setup`，用当前管理员密码或部署时设置的 `SETUP_TOKEN` 重置；留空会生成并显示一个新密码。若没有当前密码且尚未配置 `SETUP_TOKEN`，可在运行环境中设置该变量并重启，再通过 `/setup` 重置。PaaS/Node 自托管要在 PaaS 环境变量面板设置，单独在 SSH shell 里 `export` 不会改变正在运行的服务。

如果设置了 `INITIAL_ADMIN_PASSWORD`，它会覆盖 `/setup` 表单里提交的新密码；要使用表单输入的密码，请先取消该变量并重启，或把变量改成期望的密码。管理员密码至少 6 个字符。不要直接在数据库里写旧版 bcrypt 哈希：Node 自托管使用 SQLite，且旧版示例把密码设为 `admin`（不足 6 位，无法通过管理员登录校验）。

> 排查用：未启用 `SETUP_TOKEN` 时，`GET /setup` 带 `Accept: application/json` 返回
> `{"initialized":true,"adminCount":1,"db":true,"kv":true,...}`，能快速确认初始化状态与绑定。

### 完全不设任何变量也不影响启动

| 变量 | 不设置时的行为 |
| --- | --- |
| `SESSION_SECRET` | 首次请求自动生成 24 字节随机密钥并存入 `CONFIG_KV`（跨 isolate 复用，重启不失效）。想自己掌控密钥时再用 `wrangler pages secret put SESSION_SECRET` 覆盖。 |
| `INITIAL_ADMIN_PASSWORD` | `/setup` 随机生成 16 位密码并显示在页面上；随时可回 `/setup` 凭当前密码或 `SETUP_TOKEN` 再生成一个。 |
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
* 忘记密码：访问 `/setup` 页面里的重置表单，输入**当前密码**或部署时设置的 `SETUP_TOKEN`，即可重置（不需要登录）。
* 两者都没有时：先在运行环境配置新的 `SETUP_TOKEN` 并重启，再通过 `/setup` 重置。Node/PaaS 自托管需在 PaaS 环境变量面板配置；Cloudflare 部署需在对应环境配置变量。重置成功后可移除该变量。
* 不要执行 `DELETE FROM auth_tokens` 期待它重置密码——这只会清除登录会话；也不要直接手工写 `users.password` 哈希。Node/PaaS 使用 SQLite，不是 D1。
* 没有任何凭据时 `POST /setup` 不会重置密码——否则任何人都能接管实例。

### 为什么「网页拖拽」一定要补绑定（官方限制，不是本项目的问题）

Cloudflare Pages 应用绑定/兼容标志只有两条通道：

| 通道 | 能应用 `wrangler.jsonc` 里的绑定吗 | 说明 |
| --- | --- | --- |
| Git 集成（连接 GitHub 仓库） | ✅ 能 | Cloudflare 自己构建，读到仓库里的 `wrangler.jsonc` 并应用 |
| `wrangler pages deploy`（CLI / Actions） | ✅ 能 | 上传时会把 `wrangler_config_hash` 一起提交，Pages 据此应用配置 |
| **网页拖拽 / Upload assets** | ❌ **不能** | 只上传静态文件，既不上报配置，也没有绑定输入框 |

所以「拖 zip → 自动有 D1/KV」在物理上不存在。三条可行路线，按省心程度排序：

#### ① 一条命令（推荐，1 分钟）

```bash
export CLOUDFLARE_API_TOKEN=...   # Pages:Edit + Workers KV:Edit + D1:Edit
export CLOUDFLARE_ACCOUNT_ID=...
npm run deploy:pages              # 建资源 → 回写配置 → 部署 → 写绑定
```

#### ② 已经用网页拖拽传上去了：补一条命令（不用重传、不用 clone 仓库）

```bash
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
CF_PAGES_URL=https://你的项目.pages.dev npm run bind
# 或 npx 直接跑：npm run bind -- --project 你的项目名
```

它会自动找到项目（`--project` > `CF_PROJECT_URL` > `wrangler.jsonc` 的 `name`）、
创建（或复用）`CONFIG_KV` 与 `netfile-db`、把绑定写进 **production + preview**、
并清掉老项目残留的 `nodejs_compat`。**最后只需在 Deployments 里点一次 Redeploy。**

#### ③ 控制台手动（无命令行）

项目 → **Settings → Bindings**：

* **Add → D1 database**：Variable name `DB`，选一个数据库（没有就新建）
* **Add → KV namespace**：Variable name `CONFIG_KV`，选一个命名空间（没有就新建）
* 回到 **Deployments** → 对最新部署点 **Redeploy**

配好之前访问站点不会只给一句 500，而是一张**自助修复页**（503 页面），
直接告诉你缺哪个绑定、三种补法各怎么做。

#### 用 Git 集成就能彻底免手动（推荐长期使用）

把仓库连到 Pages：**Create application → Pages → Connect to Git**，构建设置填：

| 项 | 值 |
| --- | --- |
| Framework preset | None |
| Build command | `npm run build` |
| Build output directory | `public` |
| 环境变量 | 可选，一般不需要 |

之后每次 push，Cloudflare 自己构建并读取仓库里的 `wrangler.jsonc` 应用绑定——
**绑定、兼容性标志、密钥都不用再点**。首次仍需让 KV/D1 存在一次：

* 用 `npm run deploy:pages` 跑一次（顺带把 ID 回写进 `wrangler.jsonc` 并提交），或
* 在控制台建好两个资源后，把 ID 填进 `wrangler.jsonc` 的 `id` / `database_id` 再 push。

> `wrangler.jsonc` 里带着 `pages_build_output_dir`，一旦被 Pages 采用，dashboard 对应字段会变成只读——
> 配置只有一个来源（仓库），不会再出现「控制台和代码打架」。

### 静态资源缓存与版本号

前端在 HTML 里引用的是 `/manager.js`、`/manager.css` 这种稳定路径。如果让 CDN/浏览器长期缓存它们，
发版后用户会「怎么刷都是旧代码」。所以构建时会做两件事：

1. **内容指纹**：`scripts/asset-version.mjs` 对 `public/` 下所有 js/css/字体/图片算哈希（12 位），
   注入 `_worker.js`，渲染 HTML 时自动把引用改写成 `/manager.js?v=<指纹>`。
2. **缓存策略**（生成的 `public/_headers`，Pages 自动识别）：

| 路径 | Cache-Control | 理由 |
| --- | --- | --- |
| `/`、`*.html` | `no-cache` | 页面必须回源，才能拿到新的版本号 |
| `/vendor/*`、`*.js`、`*.css` | `public, max-age=31536000, immutable` | URL 带指纹，内容变了 URL 就变 |
| `/api/*` | `no-store` | API 默认禁用缓存；公开分享元数据由 worker 设为私有重验证 |
| `/share/*` | `no-cache` | 分享页壳须重验证；文件正文由 worker 用私有 ETag 控制 |

分享文件正文使用 `private, no-cache, must-revalidate` 和 ETag：浏览器可以保留私有副本，但每次复用前都会向 worker 验证；文件更新后返回新正文，未变化则返回 `304`。密码认证响应与动态 ZIP 仍使用 `no-store`。

副作用是好的：发版后用户只要刷新一次 HTML，就会自动拿到全新的 JS/CSS，不会出现新旧混用。

### 开始使用
初始化完成后访问首页 `/` 登录即可。
* **账号**: `admin`
* **密码**: 初始化时设置/生成的密码
* *请登录后立即修改密码。*

> **匿名注册默认关闭。** 想放开时不用改配置、也不用重新部署：登录后台，在「注册与邀请码」里勾选**开放自由注册**即可，立即生效；取消勾选立即恢复关闭。
>
> 保持关闭时，有三种方式给人开号：
> 1. 管理员在后台「用户管理」里直接添加；
> 2. 后台「注册与邀请码」里生成邀请码（形如 `XXXX-XXXX-XXXX`，可限制使用次数与有效期），把邀请码发给对方在注册页填写；
> 3. 老部署若设了环境变量 `ALLOW_REGISTRATION=true` 仍然有效 —— 但只要在面板上保存过一次开关，就以面板设置为准（`POST /api/admin/registration` 传 `{"allowRegistration":true|false}` 可脚本化操作）。

### 定时清理
Pages Functions 不支持 `scheduled` 事件，因此应用会在请求路径上执行“每天最多一次”的兜底清理（过期会话、回收站超过保留期的内容）；管理员也可以调用 `POST /api/admin/maintenance` 手动触发。若以 Worker + Cron Trigger 方式部署，`scheduled` 处理器同样会工作。

### 系统备份与恢复
管理后台「系统备份与恢复」支持加密下载、上传恢复，以及将加密备份自动写入已配置的 WebDAV、S3 或 Telegram 存储源；普通 Node.js 自托管还支持本地文件系统源。

* 备份包含所有用户账户资料（含密码哈希与两步验证资料）、权限、目录/文件索引、分享、挂载关系、系统配置和存储源凭据；不会包含实际文件内容，文件对象仍在原存储源。
* 登录会话令牌不写入备份；恢复时会清空所有会话，所有用户需要重新登录。恢复会替换当前数据库与配置，操作前会要求确认。
* 备份使用 AES-GCM 加密。在线备份、离线下载和文件恢复统一使用管理后台设置的同一个口令：首次在备份设置中输入任意非空口令并保存即可，不限制长度；口令保存在 `CONFIG_KV`，不会写入备份文件。迁移部署时先在新部署保存相同口令；更换口令后，旧备份仍需原口令才能解密。旧部署若已设置 `BACKUP_ENCRYPTION_KEY` Pages Secret，在后台口令尚未设置时仍会使用该 Secret 作为兼容后备。
* 默认每 24 小时备份一次；S3 / WebDAV 以及 Node 自托管的本地源默认按每个存储源与目录分别保留最近 7 份。后台可自定义频率、保留份数和变更后的合并等待时间。Pages 采用请求驱动：达到时间/变更条件后，需等下一次站点请求才执行；站点无人访问期间不会运行。Worker + Cron 部署也会在定时事件中检查备份。
* 在线备份目标下拉框支持直接新增专用 WebDAV 目标；该目标仅用于备份，不会加入普通存储源列表、创建挂载目录或改变默认存储。普通存储源也可作为备份目标。
* S3 / WebDAV 将备份文件写入指定远端目录；Node 自托管的本地源将备份文件放在该源目录中。Telegram Bot API 没有真实目录，备份作为独立文档发到配置的 Chat，目录字段会写入消息说明。为确保历史消息及文件 ID 不被清除、旧版本仍可下载和恢复，Telegram 备份不会按保留份数自动删除；请注意 Telegram Chat 的长期占用。
* 建议在变更部署、轮换存储凭据或清理远端备份前，先下载一份离线 `.wdbak` 并验证口令。
### 重置账户密码
管理员密码统一通过 `/setup` 重置；请参阅前文「忘记密码 / 重置」。不要使用旧版将密码设为 `admin` 的 SQL 示例，该密码不满足当前管理员最小长度要求。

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
* 同一文件仅能创建一条分享链接（撤销后可重新创建）；文件夹可创建多条链接。链接可单独设置密码、有效期、下载次数上限，并生成二维码。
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
* 管理员后台：存储连接测试、存储对账（找出丢失对象与孤儿对象）、邀请码、用量与审计、强制下线、存储源管理（S3 / WebDAV / Telegram / R2；本地文件系统仅在 Node 自托管开放）。扫描导入保留远端对象 key 的子目录；`userId/folderId/objectKey` 会映射回仍存在的本地目录，隐藏、不安全、挂载或跨源冲突路径会跳过。
* **多存储源**：同时挂载多个存储后端（例如「主 S3 + 家里 NAS 的 WebDAV + R2」；Node 自托管还可添加本地文件系统源），类型可混搭，支持按目录挂载、按源限额与用量统计。

### 多存储源怎么用

后台只有一个**存储源**列表，没有「存储模式」这种全局切换——和 OpenList 一样，所有后端都是平等的源。

1. 后台 → **存储源** → 「+ 添加存储源」，**先选类型**（WebDAV / S3 / Telegram / R2；Node 自托管还可选本地文件系统）再填参数、命名（例如「家里 NAS」）。
   每种类型都可以添加任意多个，不同类型的源可以同时存在，互不影响。
2. 同一个表单里填 **挂载目录名称**（例如「家里 NAS」）和可选的**远端路径**，保存后系统会自动在你的根目录建一个同名文件夹并挂到这个源上。
   之后直接往这个文件夹里上传即可，不用再去别处填目录 ID。
3. 每个源都能单独「编辑」「测试」「停用」「删除」；「设为默认」决定**没有指定归属的目录**（比如直接在根目录上传）写到哪。
4. 想改已存在的目录挂到哪个源，用面板下方的「挂到已有目录（高级）」；删除源时，它自动建的挂载目录会一起清掉，手动挂的目录保留但自动解除挂载。

几个必须知道的规则：

- **历史文件不会丢**：每个文件/目录都会记住自己属于哪个源（`files.storage_id` / `folders.storage_id`），换默认源、加新源都不影响已有内容的读取。
- **挂载点必须是空目录**，否则原有文件会被遮住（接口会拒绝并说明原因）。
- **有内容的源不能停用或删除**（会返回「该源上还有 N 个文件」），避免数据变成孤儿。只剩挂载目录时可以直接删，挂载点会被解开而不会卡住。
- **挂载路径不能跳出源的目录**：远端路径必须是源内的绝对路径，含 `..` 的写法会被拒绝（`/../etc` 在服务端会归一化成 `/etc`，等于拿到授权范围之外的目录）。
- **旧部署不用动**：升级前配的 `storageMode` + `s3` / `webdav` / `telegram` 会自动识别成一个源（列表里标注「由旧配置自动识别」），首次进后台直接把它「编辑」成正式的源即可。
- **大文件直传跟随目录所属的源**：S3 类型的源支持浏览器直传，直传只会写到目标目录所属的那个源；如果那个源不是 S3，会自动回退成经 Worker 上传。
- **S3 直传需要配置桶 CORS**：允许网盘站点的精确 Origin、`PUT` 方法和 `Content-Type` 请求头（浏览器会先发 `OPTIONS` 预检）。CORS 拒绝时，95 MB 以内的文件会回退到 Worker 代理上传；更大的文件无法走代理。
- **源级容量上限**：添加或编辑存储源时直接按 GB 填数字（例如 `300` 即 `300GB`），留空 / `0` 表示不限。超出上限时按源拒绝写入——网页上传返回 413 并说明「已用 / 上限」，WebDAV 客户端收到 507 Insufficient Storage。
- **按源统计用量**：「记录占用」这一列实时统计每个源上当前文件的大小与数量，超过 80% 变黄、超过 95% 变红。它**不含**历史版本与回收站里的内容，所以可能小于存储后端上的实际占用；已删除的源如果有残留数据，会在表格下方单独提示。
- 想接阿里云盘 / 115 / OneDrive 这类个人网盘，不用改代码：先跑一个 [OpenList](https://github.com/OpenListTeam/OpenList)，在它里面挂载那些网盘并开 WebDAV，然后在本项目里添加一个 WebDAV 源指向它即可。

> **记录类功能默认关闭。** 后台「记录类功能」里有三个独立开关：审计日志、操作记录、用量统计。关着的时候既不写库也不显示，省掉这些写入；打开后才开始记录。
>
> ⚠️ **关闭会清空该功能已保存的历史数据**（界面会二次确认、并显示清空了多少行），不可恢复。
>
> 「登录会话」（设备 / IP / 登录时间）不提供开关：会话令牌本身就是登录凭证，关掉等于所有人都登不上。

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
