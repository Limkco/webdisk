## ☁️ 通过 Cloudflare Dashboard 手动上传部署或github导入

可以直接通过 Cloudflare 网页控制台完成部署。这种方式非常直观，适合手动发布。
# 支持webdav/S3/telegram,打造属于自己的专属网盘。
## 受限于Cloudflare的内存和CPU的限制，文件夹下载由浏览器端打包（JSZip，STORE 模式只打包不压缩）；公开分享的文件夹则由服务端流式输出 ZIP。

> **构建产物只有一层 zip**：GitHub Actions 会生成 `webdisk-pages.zip`（`build-output/` 目录内容，即 `public/` + 构建出的 `_worker.js`），
> 上传 artifact 时设置 `compression-level: 0`，下载到的就是可直接拖进 Cloudflare Pages 的压缩包，不会再套一层。
### 1. 准备工作
    * 登录 Cloudflare Dashboard。
    * 在左侧菜单 Workers & Pages-> KV 中，创建一个命名空间（建议命名：netdrv-kv）。
    * 在左侧菜单 Workers & Pages -> D1 中，创建一个数据库（建议命名：netfile-db）。

### 2. 创建项目并上传代码
1.  进入 **Workers & Pages** 页面。
2.  点击 **Create application** -> 切换到 **Pages** 标签 -> 点击 **Upload assets**。
3.  输入项目名称，点击 **Create project**。
4.  在 **"Upload assets"** 步骤，将你准备好的文件夹内的**所有文件**拖入上传区域。
5.  点击 **Deploy site**。
    > ⚠️ **注意**：此时虽然显示部署成功，但网站还无法正常运行（会报错 500），因为尚未绑定数据库和设置兼容性标志。请继续下一步。

### 3. 配置项目设置 (关键步骤)
进入你刚创建的 Pages 项目页面，点击顶部的 **Settings (设置)** 选项卡。

#### A. 设置兼容性标志 (必须)
1.  点击左侧菜单的 **Functions (函数)**。
2.  向下滚动找到 **Compatibility Flags** 区域。
3.  点击 **Configuration** -> **Add compatibility flag**。
4.  输入：`nodejs_compat`
    * *这是后端运行所必需的标志。*
5.  点击 **Save**。

#### B. 绑定存储资源 (必须)
继续在 **Functions** 页面，向下滚动到 **R2, D1, KV binding** 区域。你需要添加以下两个绑定，**变量名称必须严格一致**：

1.  **KV Namespace Bindings**:
    * 点击 **Add binding**。
    * **Variable name (变量名)**: `CONFIG_KV`
    * **KV Namespace**: 选择你在第 1 步创建的 KV（如 `netdrv-kv`）。
    * 点击 **Save**。

2.  **D1 Database Bindings**:
    * 点击 **Add binding**。
    * **Variable name (变量名)**: `DB`
    * **D1 Database**: 选择你在第 1 步创建的 D1 数据库（如 `netfile-db`）。
    * 点击 **Save**。

3.  **R2 Bucket Binding（可选）**:
    * 点击 **Add binding**。
    * **Variable name (变量名)**: `R2`
    * **R2 Bucket**: 选择或新建一个存储桶。
    * 点击 **Save**。
    * *只有绑定了 `R2`，后台的存储模式里才会出现 “Cloudflare R2” 选项。R2 走 Workers 内部绑定，不需要填写密钥，也不能生成预签名直链。*

#### C. 设置环境变量（必须）
1.  点击左侧菜单的 **Environment variables (环境变量)**。
2.  点击 **Add variable**（建议使用 **Encrypt / Secret** 类型）。
3.  添加变量：
    * **Variable name**: `SESSION_SECRET`
    * **Value**: 至少 16 个字符的随机字符串（例如 `openssl rand -hex 32` 的输出）
4.  点击 **Save**。

> ⚠️ 代码不再内置默认密钥。缺少 `SESSION_SECRET` 时所有请求会直接返回 500，这是为了避免所有部署共用同一加密/签名密钥。

可选环境变量：

| 变量 | 说明 |
| --- | --- |
| `SETUP_TOKEN` | 保护首次 `/setup`，访问时需带 `?token=...` |
| `INITIAL_ADMIN_PASSWORD` | 指定首次初始化时的管理员密码（不设置则随机生成） |
| `ALLOW_REGISTRATION` | 设为 `true` 才允许匿名注册，默认关闭 |
| `TRASH_RETENTION_DAYS` | 回收站保留天数，默认 30 |
| `TG_BOT_TOKEN` / `TG_CHAT_ID` | Telegram 存储模式 |

### 4. 重新部署 (让配置生效)
修改了绑定和配置后，必须重新部署一次才能生效。
1.  点击顶部的 **Deployments (部署)** 选项卡。
2.  点击 **Create new deployment**。
3.  **再次上传** 同样的构建文件夹。
4.  等待部署完成。

### 5. 初始化数据库
1.  部署成功后，在浏览器访问初始化页面：
    `https://您的项目域名.pages.dev/setup`
    *(注意：是 `/setup` 路径，不是首页)*
2.  页面会创建管理员账号并显示一次性密码：
    * 设置了 `INITIAL_ADMIN_PASSWORD` 时使用该密码；
    * 否则随机生成，**只在本次响应中显示**，请立即保存。
3.  管理员创建成功后 `/setup` 会自动失效（再次访问返回 403），不再提供“重置 admin 权限”入口。
    * 如果设置了 `SETUP_TOKEN`，需要访问 `/setup?token=<SETUP_TOKEN>`。

### 6. 开始使用
现在您可以访问首页 `/` 并登录了。
* **账号**: `admin`
* **密码**: 初始化时设置/生成的密码
* *请登录后立即修改密码。*

> 匿名注册默认关闭。需要开放时设置 `ALLOW_REGISTRATION=true`，或由管理员在后台添加用户。
> 也可以保持关闭、在后台「邀请码」里生成邀请码（形如 `XXXX-XXXX-XXXX`，可限制使用次数与有效期），把邀请码发给对方在注册页填写即可。

### 6.1 定时清理
Pages Functions 不支持 `scheduled` 事件，因此应用会在请求路径上执行“每天最多一次”的兜底清理（过期会话、回收站超过保留期的内容）；管理员也可以调用 `POST /api/admin/maintenance` 手动触发。若以 Worker + Cron Trigger 方式部署，`scheduled` 处理器同样会工作。
### 7. 重置账户密码
执行 SQL 语句
登陆 Cloudflare Dashboard，进入 D1 数据库 Console 控制台，执行以下 SQL   
```bash
UPDATE users SET password = '$2a$10$KgtZ.y6HUmQBTRUA0FVKqO5s0esptlR5HupHYvgh.H.g7gpDkPDl.' WHERE username = 'admin'
```  
可将密码重置为账号 admin / 密码 admin

### 8. 重置加密文件夹密码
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

### 9. 功能速览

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
