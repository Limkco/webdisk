import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

import Database from './database.js';
import ConfigManager from './config.js';
import * as data from './data.js';
import { initStorage } from './storage/index.js';
import { initCrypto, encrypt, decrypt, createSignedToken, verifySignedToken } from './crypto.js';
import { createZipStream } from './zip.js'; 

const app = new Hono();

// =================================================================================
// [配置] 部署版本控制
// =================================================================================
// 修改此版本号并重新部署，会触发数据库自动迁移（建表 / 补列 / 建索引）
// =================================================================================
const DEPLOY_VERSION = 'v1.1.0_20261123_security_fix';

// =================================================================================
// 0. 辅助函数：处理 Pages 静态资源
// =================================================================================
// Pages 的 ASSETS.fetch() 返回的 Response headers 是只读的。
// 一旦把它存进 Hono 的 c.res，后续 Hono 自身（以及安全头中间件）对 headers 的写操作
// 都会抛 "Can't modify immutable headers"。所以这里统一复制成可写 Response。
const toMutableResponse = (res) => new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers)
});

const servePage = async (c, filename) => {
    if (c.env.ASSETS) {
        const url = new URL(c.req.url);
        url.pathname = '/' + filename.replace(/\.html$/, '');
        return toMutableResponse(await c.env.ASSETS.fetch(new Request(url, c.req.raw)));
    }
    return c.text("Environment Error: ASSETS binding not found", 500);
};

// =================================================================================
// [重构] 系统自动维护任务 (数据库迁移 & WebDAV 推送)
// =================================================================================

async function executeSystemTasks(c, force = false) {
    try {
        const kv = c.env.CONFIG_KV;
        const kvKey = 'system_deployed_version';

        // 检查版本号，决定是否执行维护任务
        if (!force) {
            const lastVersion = await kv.get(kvKey);
            if (lastVersion === DEPLOY_VERSION) {
                return { success: true, skipped: true };
            }
        }

        console.log(`[System] 检测到新版本/强制执行 (${DEPLOY_VERSION})，开始数据库迁移...`);

        // 自动执行数据库迁移（建表 / 补列 / 建索引）
        const db = c.get('db');
        if (db) {
            await db.initDB();
            console.log('[System] 数据库自动迁移完成');
        }

        // 更新 KV 中的版本号，标记任务完成
        await kv.put(kvKey, DEPLOY_VERSION);
        return { success: true };

    } catch (e) {
        console.error('[System] 维护任务异常:', e);
        return { success: false, message: e.message };
    }
}

// =================================================================================
// 1. 全局错误处理
// =================================================================================
app.onError((err, c) => {
    const requestId = (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now())).slice(0, 8);
    console.error(`❌ [FATAL ${requestId}]`, err);

    const isApi = c.req.path.startsWith('/api') || (c.req.header('accept') || '').includes('json');
    const isSchemaError = err && typeof err.message === 'string' && err.message.includes('no such column');

    if (isApi) {
        return c.json({
            success: false,
            message: isSchemaError ? '数据库结构不匹配，请联系管理员执行数据库迁移。' : '服务器内部错误',
            requestId
        }, 500);
    }

    return c.text(`❌ 系统错误（请求号 ${requestId}），请稍后重试或联系管理员。`, 500);
});

// =================================================================================
// 安全响应头 + 跨站请求防护
// =================================================================================
// 从 Origin / Host / X-Forwarded-Host 中提取主机名（忽略协议与端口）。
// 只比较 .host 会在 Pages、自定义域名、反向代理等场景下误判同源请求。
function normalizeHostname(value) {
    if (!value || typeof value !== 'string') return '';
    const first = value.split(',')[0].trim();
    if (!first) return '';
    try {
        const url = new URL(first.includes('://') ? first : `http://${first}`);
        return url.hostname.toLowerCase();
    } catch (e) {
        return '';
    }
}

function isSameOriginRequest(c) {
    const originHost = normalizeHostname(c.req.header('origin'));
    const secFetchSite = (c.req.header('sec-fetch-site') || '').toLowerCase();

    const requestHosts = new Set();
    const urlHost = normalizeHostname(c.req.url);
    if (urlHost) requestHosts.add(urlHost);

    for (const raw of [c.req.header('host'), c.req.header('x-forwarded-host')]) {
        const host = normalizeHostname(raw);
        if (host) requestHosts.add(host);
    }

    // 主机名一致即视为同源（忽略端口；兼容自定义域名 / 反代改写）
    if (originHost && requestHosts.has(originHost)) return true;

    // 浏览器自动携带、页面脚本无法伪造的 Fetch Metadata
    if (secFetchSite) {
        return secFetchSite === 'same-origin' || secFetchSite === 'none';
    }

    // 没有 Origin 的写请求通常来自非浏览器客户端（curl/移动端），Cookie 仍受 SameSite 保护
    return !originHost;
}

app.use('*', async (c, next) => {
    // 对写操作做 Origin 校验（Cookie 已设置 SameSite=Lax，这里再加一层）
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !isSameOriginRequest(c)) {
        console.warn('[CSRF] rejected:', {
            origin: c.req.header('origin'),
            host: c.req.header('host'),
            forwardedHost: c.req.header('x-forwarded-host'),
            secFetchSite: c.req.header('sec-fetch-site'),
            url: c.req.url
        });
        return c.json({ success: false, message: '跨站请求被拒绝' }, 403);
    }

    await next();

    const headers = c.res.headers;
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
        "script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; object-src 'none'; " +
        "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    );
});

// =================================================================================
// 解锁凭证 / 限流辅助
// =================================================================================
const FOLDER_AUTH_TTL_MS = 24 * 60 * 60 * 1000;
const SHARE_AUTH_TTL_MS = 60 * 60 * 1000;

const rateLimitBuckets = new Map();

function rateLimit(key, limit = 10, windowMs = 10 * 60 * 1000) {
    const now = Date.now();
    const record = rateLimitBuckets.get(key);

    if (!record || now - record.start > windowMs) {
        rateLimitBuckets.set(key, { start: now, count: 1 });
        if (rateLimitBuckets.size > 5000) {
            for (const [k, v] of rateLimitBuckets) {
                if (now - v.start > windowMs) rateLimitBuckets.delete(k);
            }
        }
        return true;
    }

    record.count += 1;
    return record.count <= limit;
}

function clientIp(c) {
    return c.req.header('cf-connecting-ip')
        || (c.req.header('x-forwarded-for') || '').split(',')[0].trim()
        || 'unknown';
}

function folderAuthCookieName(folderId) {
    return `folder_auth_${folderId}`;
}

function isShareUnlocked(c, token) {
    return verifySignedToken(`share:${token}`, getCookie(c, `share_auth_${token}`));
}

/**
 * 统一“锁定路径”访问控制：找到最近的已锁祖先，并校验针对该祖先的签名凭证。
 * 这修复了旧实现“判断祖先后锁、却用子目录 ID 取 Cookie”的键错位问题。
 */
async function getFolderAccess(c, db, folderId, userId) {
    const locked = await data.findLockedAncestor(db, folderId, userId);
    if (!locked) return { allowed: true, locked: null };

    const cookie = getCookie(c, folderAuthCookieName(locked.id));
    const unlocked = verifySignedToken(`folder:${userId}:${locked.id}`, cookie);
    return { allowed: unlocked, locked };
}

// =================================================================================
// 定时维护：Pages 不支持 scheduled，因此在请求驱动的路径上做“每天最多一次”的清理。
// 同时保留 scheduled 处理函数供 Worker 部署 / Cron Trigger 使用。
// =================================================================================
let maintenanceCheckedAt = 0;

async function runMaintenance(c, { force = false } = {}) {
    const kv = c.env.CONFIG_KV;
    const kvKey = 'last_maintenance_at';

    if (!force) {
        // 每个 isolate 每小时最多检查一次 KV
        if (Date.now() - maintenanceCheckedAt < 60 * 60 * 1000) return null;
        maintenanceCheckedAt = Date.now();

        const last = parseInt(await kv.get(kvKey), 10) || 0;
        if (Date.now() - last < 24 * 60 * 60 * 1000) return null;
    }

    const db = c.get('db');
    if (!db) return null;

    const result = { tokens: false, trash: false };

    try {
        await data.cleanupExpiredTokens(db);
        result.tokens = true;
    } catch (e) {
        console.error('[Maintenance] Token 清理失败:', e);
    }

    try {
        const config = c.get('config') || {};
        if (config.storageMode) {
            let storage = c.get('storage');
            if (!storage) storage = initStorage(config, c.env);
            const retentionDays = Number(c.env.TRASH_RETENTION_DAYS) > 0 ? Number(c.env.TRASH_RETENTION_DAYS) : 30;
            await data.cleanupTrash(db, storage, retentionDays);
            result.trash = true;
        }
    } catch (e) {
        console.error('[Maintenance] 回收站清理失败:', e);
    }

    await kv.put(kvKey, String(Date.now()));
    console.log('[Maintenance] 清理完成', result);
    return result;
}

// =================================================================================
// 2. 静态页面路由
// =================================================================================
app.get('/login', c => servePage(c, 'login.html'));
app.get('/register', c => servePage(c, 'register.html'));
app.get('/admin', c => servePage(c, 'admin.html'));
app.get('/editor', c => servePage(c, 'editor.html'));
app.get('/shares', c => servePage(c, 'shares.html'));
app.get('/scan', c => servePage(c, 'scan.html'));
app.get('/view/*', c => servePage(c, 'manager.html'));

// =================================================================================
// 3. 环境初始化中间件
// =================================================================================
app.use('*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    
    if (path.match(/\.(js|css|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot)$/)) {
        return await next();
    }

    try {
        if (!c.env.DB) throw new Error("缺少 D1 数据库绑定 (DB)");
        if (!c.env.CONFIG_KV) throw new Error("缺少 KV 绑定 (CONFIG_KV)");

        const secret = c.env.SESSION_SECRET;
        // 不再使用内置默认密钥：缺失时直接拒绝服务，避免所有部署共用同一加密/签名密钥
        if (!secret || String(secret).length < 16) {
            const hint = '缺少 SESSION_SECRET（至少 16 字符）。请执行 `wrangler pages secret put SESSION_SECRET` 或在 Cloudflare 控制台添加该环境变量后重新部署。';
            if (path.startsWith('/api')) return c.json({ success: false, message: hint }, 500);
            return c.text(hint, 500);
        }

        initCrypto(secret);
        c.set('db', new Database(c.env.DB));
        c.set('configManager', new ConfigManager(c.env.CONFIG_KV));

        const config = await c.get('configManager').load();
        c.set('config', config);

        if (!path.startsWith('/setup')) {
            c.executionCtx.waitUntil((async () => {
                try {
                    await executeSystemTasks(c);
                    await runMaintenance(c);
                } catch (e) {
                    console.error('[Background] 维护任务失败:', e);
                }
            })());
        }
        
        try {
            if (config.storageMode) {
                const storage = initStorage(config, c.env); 
                c.set('storage', storage);
            } else {
                 c.set('storage', null);
            }
        } catch (storageErr) {
            console.warn("⚠️ 存储初始化警告:", storageErr.message);
            c.set('storage', null);
        }
        await next();
    } catch (e) { throw e; }
});

// =================================================================================
// 4. 分享页面路由
// =================================================================================
const SHARE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>分享的文件</title>
<link rel="stylesheet" href="/manager.css"><link rel="stylesheet" href="/vendor/fontawesome/css/all.min.css">
<style>
.container{max-width:800px;margin:50px auto;padding:20px;background:#fff;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,0.1)}
.locked-screen{text-align:center}.file-icon{font-size:64px;color:#007bff;margin-bottom:20px}
.btn{display:inline-block;padding:10px 20px;background:#007bff;color:#fff;text-decoration:none;border-radius:5px;cursor:pointer;border:none}
.list-item{display:flex;align-items:center;padding:10px;border-bottom:1px solid #eee}
.list-item a{text-decoration:none;color:inherit;display:flex;align-items:center;width:100%}
.list-item i{margin-right:10px;width:20px;text-align:center}.error-msg{color:red;margin-top:10px}
pre{white-space:pre-wrap;word-wrap:break-word;background:#f8f9fa;padding:15px;border-radius:4px;border:1px solid #eee;max-height:60vh;overflow:auto;text-align:left;font-family:Consolas,monaco,monospace}
</style>
</head>
<body>
<div class="container" id="app"><h2 style="text-align:center;">正在加载...</h2></div>
<script>
const pathParts=window.location.pathname.split('/');const token=pathParts.pop();
const app=document.getElementById('app');

function escapeHtml(t){if(!t)return'';return t.replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'})[m])}
function formatSize(b){if(b===0)return'0 B';const k=1024,s=['B','KB','MB','GB','TB'],i=Math.floor(Math.log(b)/Math.log(k));return parseFloat((b/Math.pow(k,i)).toFixed(2))+' '+s[i]}

async function load(){
    try{
        const res=await fetch('/api/public/share/'+token);
        const data=await res.json();
        if(!res.ok)throw new Error(data.message||'加载失败');
        if(data.isLocked&&!data.isUnlocked){renderPasswordForm(data.name)}
        else if(data.type==='file'){renderFile(data)}
        else{renderFolder(data)}
    }catch(e){app.innerHTML='<div style="text-align:center;color:red;"><h3>错误</h3><p>'+e.message+'</p></div>'}
}

function renderPasswordForm(name){
    app.innerHTML='<div class="locked-screen"><i class="fas fa-lock file-icon"></i><h3>'+escapeHtml(name)+' 受密码保护</h3><div style="margin:20px 0;"><input type="password" id="pass" placeholder="输入密码" style="padding:8px;width:60%"></div><div><button onclick="submitPass()" class="btn">解锁</button></div><p id="err" class="error-msg"></p></div>';
}

window.submitPass=async()=>{
    const pass=document.getElementById('pass').value;
    const res=await fetch('/api/public/share/'+token+'/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pass})});
    const d=await res.json();
    if(d.success) window.location.reload(); 
    else document.getElementById('err').textContent=d.message
};

function renderFile(data){
    const ext = (data.name||'').split('.').pop().toLowerCase();
    const isImg = ['jpg','jpeg','png','gif','webp','svg','bmp'].includes(ext);
    const isVideo = ['mp4','webm','mov','avi','mkv'].includes(ext);
    const isText = ['txt','md','js','json','css','html','xml','log','ini','conf','sh','yaml'].includes(ext);
    
    let preview = '';
    if(isImg) preview = '<div style="margin:20px 0;"><img src="'+data.downloadUrl+'" style="max-width:100%;max-height:80vh;border-radius:4px;"></div>';
    else if(isVideo) preview = '<div style="margin:20px 0;"><video src="'+data.downloadUrl+'" controls style="max-width:100%;max-height:80vh;border-radius:4px;"></video></div>';
    else if(isText) {
        preview = '<div id="txt-pv" style="margin-top:20px;">正在加载文本内容...</div>';
        fetch(data.downloadUrl).then(r=>r.text()).then(t=>{
            const el=document.getElementById('txt-pv');
            if(el){el.innerHTML='<pre>'+escapeHtml(t.slice(0,100000))+(t.length>100000?'\\n... (内容过长截断)':'')+'</pre>'}
        }).catch(e=>{
            const el=document.getElementById('txt-pv');if(el)el.innerHTML='<span style="color:red">文本预览加载失败</span>'
        });
    }

    const html = '<div style="text-align:center;">'+
        '<div class="file-icon"><i class="fas fa-'+(isImg?'image':(isVideo?'video':(isText?'file-alt':'file')))+'"></i></div>'+
        '<h2>'+escapeHtml(data.name)+'</h2>'+
        '<p style="color:#666;">大小: '+formatSize(data.size)+' <span style="margin:0 10px;">|</span> 时间: '+new Date(data.date).toLocaleString()+'</p>'+
        preview+
        '<div style="margin-top:30px;"><a href="'+data.downloadUrl+'" class="btn primary-btn"><i class="fas fa-download"></i> 下载文件</a></div>'+
    '</div>';
    app.innerHTML = html;
}

function renderFolder(data){
    let html='<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">'+
        '<h3 style="margin:0;">'+escapeHtml(data.name)+' (文件夹)</h3>'+
        '<a href="/share/download-folder/'+token+'" target="_blank" class="btn" style="font-size:14px;padding:6px 12px;background:#28a745;">'+
            '<i class="fas fa-download"></i> 打包下载'+
        '</a>'+
    '</div>'+
    '<div class="list">';
    if(data.folders)data.folders.forEach(f=>{html+='<div class="list-item"><i class="fas fa-folder" style="color:#fbc02d;"></i> <span>'+escapeHtml(f.name)+'</span></div>'});
    if(data.files)data.files.forEach(f=>{html+='<div class="list-item"><a href="/share/download/'+token+'/'+f.id+'" target="_blank"><i class="fas fa-file" style="color:#555;"></i> <span>'+escapeHtml(f.fileName||f.name)+'</span></a></div>'});
    html+='</div>';
    app.innerHTML = html;
}
load();
</script></body></html>`;

app.get('/share/view/:type/:token', async (c) => {
    const token = c.req.param('token');
    const type = c.req.param('type');

    if (type === 'file') {
        const db = c.get('db'); 
        const item = await data.getFileByShareToken(db, token);
        
        if (item) {
            let isLocked = !!item.share_password;
            if (isLocked && isShareUnlocked(c, token)) isLocked = false;

            const storage = c.get('storage');
            if (!isLocked && storage && item.mimetype && item.mimetype.startsWith('text/')) {
                try {
                    const { stream } = await storage.download(item.file_id, item.user_id);
                    return new Response(stream, {
                        headers: {
                            'Content-Type': 'text/plain; charset=utf-8',
                            'Content-Disposition': 'inline'
                        }
                    });
                } catch (e) {
                    return c.html(SHARE_HTML);
                }
            }
        }
    }
    return c.html(SHARE_HTML);
});

// =================================================================================
// 5. 认证中间件
// =================================================================================
const authMiddleware = async (c, next) => {
    const url = new URL(c.req.url);
    const path = url.pathname;
    if (path.match(/\.(js|css|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot)$/)) return await next();
    
    const publicPaths = ['/login', '/register', '/setup', '/api/public', '/share'];
    if (publicPaths.some(p => path.startsWith(p))) return await next();

    const token = getCookie(c, 'remember_me');
    if (!token) {
        if (path.startsWith('/api')) return c.json({ success: false, message: '未登录' }, 401);
        return c.redirect('/login');
    }

    const user = await data.findAuthToken(c.get('db'), token);
    if (!user || user.expires_at < Date.now()) {
        if(user) await data.deleteAuthToken(c.get('db'), token);
        deleteCookie(c, 'remember_me');
        if (path.startsWith('/api')) return c.json({ success: false, message: '会话已过期' }, 401);
        return c.redirect('/login');
    }
    c.set('user', { id: user.user_id, username: user.username, isAdmin: !!user.is_admin });
    await next();
};
app.use('*', authMiddleware);

const adminMiddleware = async (c, next) => {
    const user = c.get('user');
    if (!user || !user.isAdmin) return c.json({ success: false, message: '权限不足' }, 403);
    await next();
};

// =================================================================================
// 6. 分享相关 API
// =================================================================================
app.get('/api/public/share/:token', async (c) => {
    const token = c.req.param('token');
    const db = c.get('db');
    let item = await data.getFileByShareToken(db, token);
    let type = 'file';
    if (!item) {
        item = await data.getFolderByShareToken(db, token);
        type = 'folder';
    }
    if (!item) return c.json({ success: false, message: '分享不存在或已过期' }, 404);
    const isLocked = !!item.share_password;
    const isUnlocked = isLocked ? isShareUnlocked(c, token) : true;
    if (isLocked && !isUnlocked) {
        return c.json({ isLocked: true, isUnlocked: false, name: item.fileName || item.name, type });
    }
    if (type === 'file') {
        // 位于加密目录中的文件不能通过分享链接访问
        if (await data.isFolderPathLocked(db, item.folder_id, item.user_id)) {
            return c.json({ success: false, message: '该分享已失效' }, 404);
        }
        return c.json({ type: 'file', name: item.fileName, size: item.size, date: item.date, downloadUrl: `/share/download/${token}` });
    }

    // 位于加密路径中的文件夹，分享链接整体失效（锁定即不可见）
    if (await data.isFolderPathLocked(db, item.id, item.user_id)) {
        return c.json({ success: false, message: '该分享已失效' }, 404);
    }

    // 只暴露展示所需字段，避免外泄 file_id / tg_message_id / user_id
    const contents = await data.getPublicFolderContents(db, item.id, item.user_id);
    return c.json({ type: 'folder', name: item.name, files: contents.files, folders: contents.folders, isLocked, isUnlocked: true });
});

app.post('/api/public/share/:token/auth', async (c) => {
    const token = c.req.param('token');
    const db = c.get('db');
    const bcrypt = await import('bcryptjs');

    if (!rateLimit(`share:${clientIp(c)}:${token}`, 8, 10 * 60 * 1000)) {
        return c.json({ success: false, message: '尝试次数过多，请稍后再试' }, 429);
    }

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const password = typeof body?.password === 'string' ? body.password : '';

    let item = await data.getFileByShareToken(db, token);
    if (!item) item = await data.getFolderByShareToken(db, token);
    if (!item) return c.json({ success: false, message: '分享不存在' }, 404);
    if (!item.share_password) return c.json({ success: false, message: '该分享无需密码' }, 400);

    if (bcrypt.compareSync(password, item.share_password)) {
        setCookie(c, `share_auth_${token}`, createSignedToken(`share:${token}`, SHARE_AUTH_TTL_MS), {
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
            maxAge: Math.floor(SHARE_AUTH_TTL_MS / 1000)
        });
        return c.json({ success: true });
    }
    return c.json({ success: false, message: '密码错误' }, 401);
});

app.get('/share/download/:token', async (c) => {
    const token = c.req.param('token');
    const db = c.get('db');
    const item = await data.getFileByShareToken(db, token);
    if (!item) return c.text('File not found', 404);
    if (item.share_password && !isShareUnlocked(c, token)) {
        return c.text('Unauthorized', 401);
    }

    // 新增检查：阻止通过分享下载位于已加密目录的文件
    if (await data.isFolderPathLocked(db, item.folder_id, item.user_id)) {
        return c.text('该文件位于已加密目录，禁止通过分享下载。', 403);
    }

    const storage = c.get('storage');
    if (!storage) return c.text('Storage not configured', 500);
    try {
        const { stream, contentType, headers } = await storage.download(item.file_id, item.user_id);
        const h = new Headers(headers || {});
        h.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(item.fileName)}`);
        h.set('Content-Type', item.mimetype || contentType || 'application/octet-stream');
        return new Response(stream, { headers: h });
    } catch(e) { console.error('Share download failed:', e); return c.text('下载失败', 500); }
});

app.get('/share/download/:token/:fileId', async (c) => {
    const token = c.req.param('token');
    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const folder = await data.getFolderByShareToken(db, token);
    if (!folder) return c.text('Shared folder not found', 404);
    if (folder.share_password && !isShareUnlocked(c, token)) {
        return c.text('Unauthorized', 401);
    }
    const files = await data.getFilesByIds(db, [fileId], folder.user_id);
    if (!files.length) return c.text('File not found', 404);
    const file = files[0];
    if (file.folder_id !== folder.id) return c.text('File does not belong to this shared folder', 403);

    // 新增检查：阻止通过分享下载位于已加密目录的文件
    if (await data.isFolderPathLocked(db, file.folder_id, folder.user_id)) {
        return c.text('该文件位于已加密目录，禁止通过分享下载。', 403);
    }

    const storage = c.get('storage');
    if (!storage) return c.text('Storage not configured', 500);
    try {
        const { stream, contentType, headers } = await storage.download(file.file_id, file.user_id);
        const h = new Headers(headers || {});
        h.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
        h.set('Content-Type', file.mimetype || contentType || 'application/octet-stream');
        return new Response(stream, { headers: h });
    } catch(e) { console.error('Share download failed:', e); return c.text('下载失败', 500); }
});

app.get('/share/download-folder/:token', async (c) => {
    const token = c.req.param('token');
    const db = c.get('db');
    
    const folder = await data.getFolderByShareToken(db, token);
    if (!folder) return c.text('Shared folder not found or expired', 404);

    if (folder.share_password && !isShareUnlocked(c, token)) {
        return c.text('Unauthorized: Password required', 401);
    }

    // 新增检查：禁止打包下载位于已加密路径的共享文件夹
    if (await data.isFolderPathLocked(db, folder.id, folder.user_id)) {
        return c.text('该共享文件夹位于已加密目录，禁止打包下载。', 403);
    }

    const storage = c.get('storage');
    if (!storage) return c.text('Storage not configured', 500);

    try {
        const files = await data.getShareFolderAllFiles(db, folder.id, folder.user_id);
        const zipStream = createZipStream(files, storage, folder.user_id);

        const encodedName = encodeURIComponent(folder.name + '.zip');
        return new Response(zipStream, {
            headers: {
                'Content-Type': 'application/zip',
                'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
            }
        });

    } catch (e) {
        console.error('Zip Error:', e);
        return c.text('打包下载失败', 500);
    }
});

// =================================================================================
// 7. 核心业务路由
// =================================================================================
// 首次部署初始化：仅在系统中还没有任何管理员时可用。
// 不再硬编码 SUPER_PASSWORD，也不再每次都强制把 admin 设为管理员。
app.get('/setup', async (c) => {
    const db = c.get('db');
    try {
        await db.initDB();

        const existingAdmin = await db.get('SELECT id FROM users WHERE is_admin = 1 LIMIT 1');
        if (existingAdmin) {
            return c.text('系统已初始化。若需重置管理员密码，请登录后在管理后台操作，或删除 D1 中的 auth_tokens 记录。', 403);
        }

        const setupToken = c.env.SETUP_TOKEN;
        if (setupToken && c.req.query('token') !== setupToken) {
            return c.text('需要 SETUP_TOKEN 才能完成初始化：请访问 /setup?token=<你的 SETUP_TOKEN>', 403);
        }

        if (!rateLimit(`setup:${clientIp(c)}`, 5, 60 * 60 * 1000)) {
            return c.text('尝试次数过多，请稍后再试', 429);
        }

        const bcrypt = await import('bcryptjs');
        const initialPassword = c.env.INITIAL_ADMIN_PASSWORD || (crypto.randomUUID().replace(/-/g, '').slice(0, 16));
        const hash = bcrypt.hashSync(initialPassword, 10);

        const newUser = await data.createUser(db, 'admin', hash);
        await data.createFolder(db, '/', null, newUser.id);
        await db.run('UPDATE users SET is_admin = 1 WHERE id = ?', [newUser.id]);

        return c.text(
            `✅ 初始化成功\n\n账号: admin\n密码: ${initialPassword}\n\n` +
            '请立即登录并修改密码。此页面在管理员创建后将自动失效。',
            200,
            { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
        );
    } catch (e) {
        console.error('Setup failed:', e);
        return c.text('初始化失败，请检查数据库绑定与日志。', 500);
    }
});

app.post('/login', async (c) => {
    const db = c.get('db');
    const bcrypt = await import('bcryptjs');

    if (!rateLimit(`login:${clientIp(c)}`, 10, 15 * 60 * 1000)) {
        return c.text('登录尝试次数过多，请 15 分钟后再试', 429);
    }

    let body;
    try {
        body = await c.req.parseBody();
    } catch (e) {
        return c.text('请求格式错误', 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password || username.length > 64 || password.length > 256) {
        return c.text('账号或密码错误', 401);
    }

    const user = await data.findUserByName(db, username);
    if (!user || !bcrypt.compareSync(password, user.password)) {
        return c.text('账号或密码错误', 401);
    }

    const rememberMe = body.remember === 'on' || body.remember === 'true' || body.remember === '1';
    const ttlMs = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
    const token = crypto.randomUUID().replace(/-/g, '');
    await data.createAuthToken(db, user.id, token, Date.now() + ttlMs);

    // 顺带清理过期会话，避免 auth_tokens 无限增长
    try {
        await data.cleanupExpiredTokens(db);
    } catch (e) {
        console.warn('清理过期会话失败:', e.message);
    }

    const cookieOptions = {
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/'
    };
    if (rememberMe) cookieOptions.maxAge = Math.floor(ttlMs / 1000);
    setCookie(c, 'remember_me', token, cookieOptions);
    return c.redirect('/');
});

app.post('/register', async (c) => {
    // 默认关闭匿名注册（与 /register 页面的“功能暂未开放”一致）。
    // 如需开放，请设置环境变量 ALLOW_REGISTRATION=true。
    if (String(c.env.ALLOW_REGISTRATION).toLowerCase() !== 'true') {
        return c.text('注册功能未开放，请联系管理员创建账号。', 403);
    }

    const db = c.get('db');

    if (!rateLimit(`register:${clientIp(c)}`, 5, 60 * 60 * 1000)) {
        return c.text('注册过于频繁，请稍后再试', 429);
    }

    let body;
    try {
        body = await c.req.parseBody();
    } catch (e) {
        return c.text('请求格式错误', 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!/^[^\s/\\]{2,32}$/u.test(username)) {
        return c.text('用户名需为 2-32 个字符，且不能包含空格或斜杠', 400);
    }
    if (password.length < 6 || password.length > 256) {
        return c.text('密码长度需在 6-256 个字符之间', 400);
    }
    if (await data.findUserByName(db, username)) return c.text('用户已存在', 400);

    const bcrypt = await import('bcryptjs');
    try {
        const user = await data.createUser(db, username, bcrypt.hashSync(password, 10));
        await data.createFolder(db, '/', null, user.id);
        return c.redirect('/login?registered=true');
    } catch (e) {
        console.error('Register failed:', e);
        return c.text('注册失败', 500);
    }
});

app.get('/logout', async (c) => {
    const token = getCookie(c, 'remember_me');
    if (token) await data.deleteAuthToken(c.get('db'), token);
    deleteCookie(c, 'remember_me');
    return c.redirect('/login');
});

app.get('/', async (c) => {
    const db = c.get('db'); const user = c.get('user');
    let root = await data.getRootFolder(db, user.id);
    if (!root) {
        await db.run("DELETE FROM folders WHERE user_id = ? AND parent_id IS NULL", [user.id]);
        await data.createFolder(db, '/', null, user.id);
        root = await data.getRootFolder(db, user.id);
    }
    return c.redirect(`/view/${encrypt(root.id)}`);
});
app.get('/fix-root', async (c) => c.redirect('/'));

// =================================================================================
// 8. 文件/文件夹管理 API
// =================================================================================
app.get('/api/folder/:encryptedId', async (c) => {
    try {
        const user = c.get('user');
        const db = c.get('db');
        const id = parseInt(decrypt(c.req.param('encryptedId')));
        if (isNaN(id)) return c.json({ success: false, message: '无效的文件夹 ID' }, 400);

        const folder = await data.getFolder(db, id, user.id);
        if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);

        const access = await getFolderAccess(c, db, id, user.id);
        if (!access.allowed) {
            return c.json({
                success: false,
                error: 'LOCKED',
                message: '文件夹已加密',
                lockedFolderId: encrypt(access.locked.id),
                lockedFolderName: access.locked.name
            }, 403);
        }

        const res = await data.getFolderContents(db, id, user.id);
        const path = await data.getFolderPath(db, id, user.id);
        return c.json({ contents: res, path });
    } catch (e) {
        console.error('Load folder failed:', e);
        return c.json({ success: false, message: '加载文件夹失败' }, 500);
    }
});

app.post('/api/folder/auth', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const bcrypt = await import('bcryptjs');

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const rawId = typeof body?.folderId === 'string' ? body.folderId : '';
    const id = parseInt(decrypt(rawId));
    if (isNaN(id)) return c.json({ success: false, message: '无效 ID' }, 400);

    if (!rateLimit(`folder:${user.id}:${id}`, 8, 10 * 60 * 1000)) {
        return c.json({ success: false, message: '尝试次数过多，请稍后再试' }, 429);
    }

    const password = typeof body?.password === 'string' ? body.password : '';
    const folder = await data.getFolder(db, id, user.id);
    if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);

    // 密码可能设置在当前目录，也可能设置在某个祖先目录
    let lockedId = null;
    let passwordHash = null;
    if (folder.password) {
        lockedId = folder.id;
        passwordHash = folder.password;
    } else {
        const ancestor = await data.findLockedAncestor(db, id, user.id);
        if (ancestor) {
            lockedId = ancestor.id;
            const ancestorRow = await data.getFolder(db, ancestor.id, user.id);
            passwordHash = ancestorRow ? ancestorRow.password : null;
        }
    }

    if (!lockedId || !passwordHash) {
        return c.json({ success: false, message: '该文件夹未加密' }, 400);
    }

    if (bcrypt.compareSync(password, passwordHash)) {
        setCookie(c, folderAuthCookieName(lockedId), createSignedToken(`folder:${user.id}:${lockedId}`, FOLDER_AUTH_TTL_MS), {
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
            maxAge: Math.floor(FOLDER_AUTH_TTL_MS / 1000)
        });
        return c.json({ success: true });
    }

    return c.json({ success: false, message: '密码错误' }, 403);
});

app.post('/api/folder/lock', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const user = c.get('user');
    const id = parseInt(decrypt(body.folderId));
    if (isNaN(id)) return c.json({ success: false, message: '无效的文件夹 ID' }, 400);
    const db = c.get('db');
    const folder = await data.getFolder(db, id, user.id);
    if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);
    const bcrypt = await import('bcryptjs');
    if (folder.password) {
        if (!body.oldPassword) return c.json({ success: false, message: '解除加密或修改密码需要提供原密码' }, 403);
        if (!bcrypt.compareSync(body.oldPassword, folder.password)) return c.json({ success: false, message: '原密码错误' }, 403);
    }
    const newPassword = typeof body.password === 'string' ? body.password.trim() : '';
    if (newPassword.length > 128) return c.json({ success: false, message: '密码过长' }, 400);

    let hashedPassword = null;
    if (newPassword !== '') hashedPassword = bcrypt.hashSync(newPassword, 10);
    // 记录变更前的锁定祖先，随后清除对应的解锁凭证
    const lockedAncestor = folder.password ? null : await data.findLockedAncestor(db, id, user.id);

    await data.setFolderPassword(db, id, hashedPassword, user.id);

    deleteCookie(c, folderAuthCookieName(id));
    if (lockedAncestor) deleteCookie(c, folderAuthCookieName(lockedAncestor.id));
    return c.json({ success: true });
});

app.get('/api/folders', async (c) => c.json(await data.getAllFolders(c.get('db'), c.get('user').id)));

app.post('/api/file/check', async (c) => {
    try {
        const { folderId, fileName } = await c.req.json();
        const fid = parseInt(decrypt(folderId));
        if (isNaN(fid)) return c.json({ exists: false });
        const db = c.get('db');
        const userId = c.get('user').id;

        const folder = await data.getFolder(db, fid, userId);
        if (!folder) return c.json({ exists: false, message: '文件夹不存在' });
        const access = await getFolderAccess(c, db, fid, userId);
        if (!access.allowed) return c.json({ success: false, error: 'LOCKED', message: '文件夹已加密' }, 403);

        const existingActiveFile = await db.get("SELECT 1 FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL", [fid, fileName, userId]);
        return c.json({ exists: !!existingActiveFile });
    } catch (e) { return c.json({ exists: false, error: e.message }); }
});

app.post('/api/file/save', async (c) => {
    try {
        const user = c.get('user');
        const db = c.get('db');
        const storage = c.get('storage');
        if (!storage) return c.json({ success: false, message: '存储服务未配置' }, 500);

        let body;
        try {
            body = await c.req.json();
        } catch (e) {
            return c.json({ success: false, message: '请求格式错误' }, 400);
        }

        const { id, content } = body || {};
        if (typeof id !== 'string' || typeof content !== 'string') {
            return c.json({ success: false, message: '参数错误' }, 400);
        }

        const MAX_EDIT_BYTES = 5 * 1024 * 1024;
        const contentBytes = new TextEncoder().encode(content).length;
        if (contentBytes > MAX_EDIT_BYTES) {
            return c.json({ success: false, message: '在线编辑内容不能超过 5 MB' }, 413);
        }

        const files = await data.getFilesByIds(db, [id], user.id);
        if (!files.length) return c.json({ success: false, message: '文件不存在或无权访问' }, 404);
        const fileInfo = files[0];

        if (!fileInfo.folder_id) return c.json({ success: false, message: '文件所在目录无效' }, 400);

        // 位于加密目录中的文件必须先解锁
        const access = await getFolderAccess(c, db, fileInfo.folder_id, user.id);
        if (!access.allowed) {
            return c.json({ success: false, error: 'LOCKED', message: '文件所在目录已加密，请先解锁' }, 403);
        }

        // 配额校验：编辑后的增量也要计费
        const delta = contentBytes - (Number(fileInfo.size) || 0);
        if (delta > 0 && !(await data.checkQuota(db, user.id, delta))) {
            return c.json({ success: false, message: '存储空间不足' }, 413);
        }

        const blob = new Blob([content], { type: 'text/plain; charset=utf-8' });
        const up = await storage.upload(blob, fileInfo.fileName, 'text/plain; charset=utf-8', user.id, fileInfo.folder_id);

        await data.updateFile(db, id, {
            file_id: up.fileId,
            size: blob.size,
            date: Date.now(),
            thumb_file_id: up.thumbId || null,
            tg_message_id: up.tgMessageId || null
        }, user.id);

        if (fileInfo.file_id && fileInfo.file_id !== up.fileId) {
            c.executionCtx.waitUntil(
                Promise.resolve(storage.remove(
                    [{ file_id: fileInfo.file_id, tg_message_id: fileInfo.tg_message_id }],
                    [],
                    user.id
                )).catch(err => console.warn('回收旧存储对象失败:', err))
            );
        }

        return c.json({ success: true, size: blob.size });
    } catch (e) {
        console.error('Save file failed:', e);
        return c.json({ success: false, message: '保存失败' }, 500);
    }
});

app.post('/upload', async (c) => {
    const db = c.get('db'); const storage = c.get('storage');
    const user = c.get('user'); const config = c.get('config');
    try {
        if (!storage) return c.json({ success: false, message: '存储服务未配置' }, 500);

        const folderId = parseInt(decrypt(c.req.query('folderId')));
        const conflictMode = c.req.query('conflictMode') === 'overwrite' ? 'overwrite' : 'rename';
        if (isNaN(folderId)) return c.json({ success: false, message: '无效的目录 ID' }, 400);

        const folder = await data.getFolder(db, folderId, user.id);
        if (!folder) return c.json({ success: false, message: '目标目录不存在' }, 404);

        // 统一校验最近的加密祖先目录
        const access = await getFolderAccess(c, db, folderId, user.id);
        if (!access.allowed) {
            return c.json({ success: false, message: '目标目录已加密且未解锁，禁止上传' }, 403);
        }

        let formData;
        try {
            formData = await c.req.raw.formData();
        } catch (e) {
            return c.json({ success: false, message: '上传数据解析失败' }, 400);
        }

        const files = [];
        for (const entry of formData.entries()) {
            const val = entry[1];
            if (val instanceof File && val.size >= 0) files.push(val);
        }

        if (!files.length) return c.json({ success: false, message: '未接收到文件' }, 400);

        const totalSize = files.reduce((a, b) => a + b.size, 0);
        const MAX_REQUEST_BYTES = 95 * 1024 * 1024; // Workers 请求体上限约 100 MB
        if (totalSize > MAX_REQUEST_BYTES) {
            return c.json({ success: false, message: '单次上传总大小不能超过 95 MB，请分批上传' }, 413);
        }
        if (!await data.checkQuota(db, user.id, totalSize)) {
            return c.json({ success: false, message: '空间不足' }, 413);
        }

        const results = [];
        for (const file of files) {
            try {
                if (file.size === 0) {
                    results.push({ name: file.name, success: false, error: '文件内容为空' });
                    continue;
                }

                let finalName = data.sanitizeName(file.name) || `unnamed_${Date.now()}`;
                let existing = null;

                if (conflictMode === 'overwrite') {
                    existing = await db.get(
                        "SELECT * FROM files WHERE fileName = ? AND folder_id = ? AND user_id = ? AND deleted_at IS NULL",
                        [finalName, folderId, user.id]
                    );
                } else {
                    finalName = await data.getUniqueName(db, folderId, finalName, user.id, 'file');
                }

                const up = await storage.upload(file, finalName, file.type, user.id, folderId, config);

                if (existing) {
                    await data.updateFile(db, existing.message_id, {
                        file_id: up.fileId,
                        size: file.size,
                        date: Date.now(),
                        mimetype: file.type,
                        thumb_file_id: up.thumbId || null,
                        tg_message_id: up.tgMessageId || null
                    }, user.id);

                    // 替换式写入：DB 更新成功后再尽力回收旧对象，避免存储泄漏
                    if (existing.file_id) {
                        c.executionCtx.waitUntil(
                            Promise.resolve(storage.remove(
                                [{ file_id: existing.file_id, tg_message_id: existing.tg_message_id }],
                                [],
                                user.id
                            )).catch(err => console.warn('回收旧存储对象失败:', err))
                        );
                    }
                } else {
                    const mid = crypto.randomUUID();
                    await data.addFile(db, {
                        message_id: mid,
                        fileName: finalName,
                        mimetype: file.type,
                        size: file.size,
                        file_id: up.fileId,
                        thumb_file_id: up.thumbId || null,
                        tg_message_id: up.tgMessageId || null,
                        date: Date.now()
                    }, folderId, user.id, config.storageMode);
                }
                results.push({ name: finalName, success: true });
            } catch (e) {
                console.error(`Upload failed (${file.name}):`, e);
                results.push({ name: file.name, success: false, error: '上传失败' });
            }
        }

        return c.json({ success: results.every(r => r.success), results });
    } catch (e) {
        console.error('Upload route failed:', e);
        return c.json({ success: false, message: '上传失败' }, 500);
    }
});

app.get('/download/proxy/:messageId', async (c) => {
    const user = c.get('user');
    const storage = c.get('storage');
    if(!storage) return c.text('Storage Not Configured', 500);
    const files = await data.getFilesByIds(c.get('db'), [c.req.param('messageId')], user.id);
    if (!files.length) return c.text('File Not Found', 404);

    const fileToDownload = files[0];

    const access = await getFolderAccess(c, c.get('db'), fileToDownload.folder_id, user.id);
    if (!access.allowed) {
        return c.text('操作被拒绝：目标文件位于已加密目录且未解锁，禁止下载。', 403);
    }

    try {
        const { stream, contentType, headers } = await storage.download(files[0].file_id, user.id);
        const h = new Headers(headers || {});
        h.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(files[0].fileName)}`);
        h.set('Content-Type', files[0].mimetype || contentType || 'application/octet-stream');
        return new Response(stream, { headers: h });
    } catch(e) { console.error('Share download failed:', e); return c.text('下载失败', 500); }
});

app.get('/api/thumbnail/:messageId', async (c) => {
    const user = c.get('user');
    if (!user) return c.text('Unauthorized', 401);
    const storage = c.get('storage');
    if(!storage) return c.text('Storage Error', 500);
    const files = await data.getFilesByIds(c.get('db'), [c.req.param('messageId')], user.id);
    if (!files.length) return c.text('File Not Found', 404);
    const file = files[0];

    // 缩略图同样受加密目录保护
    const access = await getFolderAccess(c, c.get('db'), file.folder_id, user.id);
    if (!access.allowed) return c.text('Forbidden', 403);

    let targetFileId = file.file_id;
    if (file.storage_type === 'telegram' && file.thumb_file_id) targetFileId = file.thumb_file_id;
    try {
        const { stream, contentType, headers } = await storage.download(targetFileId, user.id);
        const h = new Headers(headers || {});
        // 加密目录内容不允许被共享缓存长期保存
        h.set('Cache-Control', 'private, max-age=3600');
        h.set('Content-Type', file.mimetype || contentType || 'application/octet-stream');
        return new Response(stream, { headers: h });
    } catch(e) {
        console.error('Thumbnail failed:', e);
        return c.text('缩略图不可用', 404);
    }
});

app.post('/api/move', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { files, folders, targetFolderId, conflictMode } = body || {};
    const tid = parseInt(decrypt(targetFolderId));
    if (!Number.isInteger(tid) || tid <= 0) return c.json({ success: false, message: '无效的目标目录' }, 400);
    const parsedFolderIds = (folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
    const parsedFileIds = (files || []).map(String);

    try {
        const storage = c.get('storage');
        const db = c.get('db');
        const userId = c.get('user').id;

        // 目标目录必须存在且属于当前用户
        const target = await data.getFolder(db, tid, userId);
        if (!target) return c.json({ success: false, message: '目标目录不存在' }, 404);

        const access = await getFolderAccess(c, db, tid, userId);
        if (!access.allowed) {
            return c.json({ success: false, message: '目标目录已加密，禁止移动到此处' }, 403);
        }

        // 检查要移动的文件是否位于被加密路径下
        if (parsedFileIds.length > 0) {
            const fileRows = await data.getFilesByIds(db, parsedFileIds, userId);
            for (const f of fileRows) {
                if (await data.isFolderPathLocked(db, f.folder_id, userId)) {
                    return c.json({ success: false, message: `文件 "${f.fileName}" 位于已加密目录，禁止移动` }, 403);
                }
            }
        }

        // 检查要移动的文件夹本身是否被加密
        for (const fid of parsedFolderIds) {
            const folderRow = await data.getFolder(db, fid, userId);
            if (!folderRow) return c.json({ success: false, message: '源文件夹不存在' }, 404);
            if (await data.isFolderPathLocked(db, fid, userId)) {
                return c.json({ success: false, message: '源文件夹已加密，禁止移动' }, 403);
            }
        }

        await data.moveItems(db, storage, parsedFileIds, parsedFolderIds, tid, userId, conflictMode);
        return c.json({ success: true });
    } catch (e) {
        console.error('Move failed:', e);
        return c.json({ success: false, message: e.message || '移动失败' }, 400);
    }
});

app.get('/api/user/quota', async (c) => c.json(await data.getUserQuota(c.get('db'), c.get('user').id)));

app.get('/api/user/me', async (c) => {
    const user = c.get('user');
    return c.json({ id: user.id, username: user.username, isAdmin: user.isAdmin });
});

app.post('/api/user/change-password', async (c) => {
    const user = c.get('user');
    const db = c.get('db');

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const oldPassword = typeof body?.oldPassword === 'string' ? body.oldPassword : '';
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
    if (!oldPassword || !newPassword) return c.json({ success: false, message: '参数不完整' }, 400);
    if (newPassword.length < 6 || newPassword.length > 256) {
        return c.json({ success: false, message: '新密码长度需在 6-256 个字符之间' }, 400);
    }

    const userInfo = await data.findUserByName(db, user.username);
    const bcrypt = await import('bcryptjs');
    if (!userInfo || !bcrypt.compareSync(oldPassword, userInfo.password)) {
        return c.json({ success: false, message: '旧密码错误' }, 403);
    }

    await data.changeUserPassword(db, user.id, bcrypt.hashSync(newPassword, 10));

    // 修改密码后注销其他会话
    const currentToken = getCookie(c, 'remember_me');
    await data.deleteAuthTokensForUser(db, user.id, currentToken || null);

    return c.json({ success: true });
});

app.post('/api/folder/create', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const user = c.get('user');
    const db = c.get('db');
    const name = data.sanitizeName(body?.name);
    if (!name) return c.json({ success: false, message: '文件夹名称不能为空' }, 400);

    const parentId = body?.parentId ? parseInt(decrypt(body.parentId)) : null;
    if (parentId !== null && !Number.isInteger(parentId)) {
        return c.json({ success: false, message: '无效的父目录' }, 400);
    }

    if (parentId !== null) {
        const parent = await data.getFolder(db, parentId, user.id);
        if (!parent) return c.json({ success: false, message: '父目录不存在' }, 404);
        const access = await getFolderAccess(c, db, parentId, user.id);
        if (!access.allowed) return c.json({ success: false, message: '父目录已加密，请先解锁' }, 403);
    }

    try {
        const folder = await data.createFolder(db, name, parentId, user.id);
        return c.json({ success: true, folder });
    } catch (e) {
        if (e.message && e.message.includes('已存在')) {
            return c.json({ success: false, message: '同名文件夹已存在' }, 409);
        }
        return c.json({ success: false, message: e.message || '创建失败' }, 400);
    }
});

app.post('/api/delete', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const { permanent } = body || {};
    const fIds = (body?.files || []).map(String);
    const dIds = (body?.folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
    try {
        const db = c.get('db');
        const userId = c.get('user').id;

        // 新增检查：禁止删除位于已加密路径下的文件
        if (fIds.length > 0) {
            const rows = await data.getFilesByIds(db, fIds, userId);
            for (const r of rows) {
                if (await data.isFolderPathLocked(db, r.folder_id, userId)) {
                    return c.json({ success: false, message: `文件 "${r.fileName}" 位于已加密目录，禁止删除` }, 403);
                }
            }
        }

        if(permanent) await data.unifiedDelete(db, c.get('storage'), null, null, userId, fIds, dIds);
        else await data.softDeleteItems(db, fIds, dIds, userId);
        return c.json({success:true});
    } catch(e) { return c.json({success: false, message: e.message}, 400); }
});

app.get('/api/trash', async (c) => c.json(await data.getTrashContents(c.get('db'), c.get('user').id)));

app.post('/api/trash/check', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsedFolderIds = (body.folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
    const conflicts = await data.checkRestoreConflicts(
        c.get('db'),
        (body.files || []).map(String),
        parsedFolderIds,
        c.get('user').id
    );
    return c.json({ conflicts });
});

app.post('/api/trash/restore', async (c) => {
    try {
        const body = await c.req.json().catch(() => ({}));
        const parsedFolderIds = (body.folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
        const mode = body.conflictMode === 'overwrite' ? 'overwrite' : 'rename';
        await data.restoreItems(
            c.get('db'),
            c.get('storage'),
            (body.files || []).map(String),
            parsedFolderIds,
            c.get('user').id,
            mode
        );
        return c.json({ success: true });
    } catch (e) {
        return c.json({ success: false, message: e.message || '还原失败' }, 400);
    }
});

app.post('/api/trash/empty', async (c) => {
    try {
        return c.json(await data.emptyTrash(c.get('db'), c.get('storage'), c.get('user').id));
    } catch (e) {
        return c.json({ success: false, message: e.message || '清空回收站失败' }, 400);
    }
});

app.post('/api/rename', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { type, id } = body || {};
    const db = c.get('db');
    const userId = c.get('user').id;

    if (!['file', 'folder'].includes(type)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }

    const name = data.sanitizeName(body.name);
    if (!name) return c.json({ success: false, message: '名称不能为空' }, 400);

    if (await data.isItemLocked(db, type === 'folder' ? parseInt(id) : String(id), type, userId)) {
        return c.json({ success: false, message: '无法重命名：目标位于已加密目录或受保护' }, 403);
    }

    try {
        if (type === 'file') {
            await data.renameFile(db, c.get('storage'), String(id), name, userId);
        } else {
            const folderId = parseInt(id);
            if (!Number.isInteger(folderId)) return c.json({ success: false, message: '无效的文件夹 ID' }, 400);
            await data.renameFolder(db, c.get('storage'), folderId, name, userId);
        }
        return c.json({ success: true, name });
    } catch (e) {
        return c.json({ success: false, message: e.message || '重命名失败' }, 400);
    }
});

app.get('/api/search', async (c) => {
    const q = (c.req.query('q') || '').trim();
    if (!q) return c.json({ files: [], folders: [] });
    if (q.length > 100) return c.json({ success: false, message: '搜索关键词过长' }, 400);
    return c.json(await data.searchItems(c.get('db'), q, c.get('user').id));
});
app.get('/api/shares', async (c) => c.json(await data.getActiveShares(c.get('db'), c.get('user').id)));

app.post('/api/share/create', async (c) => {
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { itemId, itemType, expiresIn, customExpiresAt } = body || {};
    if (!['file', 'folder'].includes(itemType)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }

    const sharePassword = typeof body?.password === 'string' ? body.password : null;
    if (sharePassword && sharePassword.length > 128) {
        return c.json({ success: false, message: '分享密码过长' }, 400);
    }

    // 禁止为已加密目录或其内容创建公开分享
    if (await data.isItemLocked(c.get('db'), itemType === 'folder' ? parseInt(itemId) : String(itemId), itemType, c.get('user').id)) {
        return c.json({ success: false, message: '无法为已加密目录或其内容创建分享链接' }, 403);
    }

    try {
        const res = await data.createShareLink(
            c.get('db'), itemId, itemType, expiresIn, c.get('user').id, sharePassword, customExpiresAt
        );
        return res.success
            ? c.json({ success: true, link: `/share/view/${itemType}/${res.token}` })
            : c.json(res, 400);
    } catch (e) {
        return c.json({ success: false, message: e.message || '创建分享失败' }, 400);
    }
});

app.post('/api/share/cancel', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!['file', 'folder'].includes(body.itemType)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }
    await data.cancelShare(c.get('db'), body.itemType === 'folder' ? parseInt(body.itemId) : String(body.itemId), body.itemType, c.get('user').id);
    return c.json({ success: true });
});

// =================================================================================
// 9. 管理员 API
// =================================================================================

app.get('/api/admin/users', adminMiddleware, async (c) => {
    try { const users = await data.listAllUsers(c.get('db')); return c.json(users); } 
    catch(e) { return c.json({success:false, message:e.message}, 500); }
});

app.get('/api/admin/users-with-quota', adminMiddleware, async (c) => {
    try { const users = await data.listAllUsersWithQuota(c.get('db')); return c.json({users}); } 
    catch(e) { return c.json({success:false, message:e.message}, 500); }
});

app.get('/api/admin/storage-mode', adminMiddleware, async (c) => c.json({ mode: c.get('config').storageMode }));

app.post('/api/admin/storage-mode', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const allowed = ['', 's3', 'webdav', 'telegram'];
    if (!allowed.includes(body.mode)) {
        return c.json({ success: false, message: '不支持的存储模式' }, 400);
    }
    await c.get('configManager').save({ storageMode: body.mode });
    return c.json({ success: true });
});

app.get('/api/admin/webdav', adminMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const webdav = config.webdav || {};
    return c.json([{
        ...webdav,
        password: '',
        hasPassword: !!webdav.password
    }]);
});

app.post('/api/admin/webdav', adminMiddleware, async (c) => {
    let webdavConfig = await c.req.json().catch(() => ({}));
    if (Array.isArray(webdavConfig)) webdavConfig = webdavConfig[0] || {};
    if (typeof webdavConfig !== 'object' || webdavConfig === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    if (webdavConfig.endpoint && !/^https?:\/\//i.test(webdavConfig.endpoint)) {
        return c.json({ success: false, message: 'Endpoint 必须是 http(s) 地址' }, 400);
    }
    await c.get('configManager').save({ webdav: webdavConfig });
    return c.json({ success: true });
});

app.get('/api/admin/s3', adminMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const s3 = config.s3 || {};
    return c.json({
        s3: {
            ...s3,
            secretAccessKey: '',
            hasSecretAccessKey: !!s3.secretAccessKey
        }
    });
});

app.post('/api/admin/s3', adminMiddleware, async (c) => {
    const s3Config = await c.req.json().catch(() => ({}));
    if (typeof s3Config !== 'object' || s3Config === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    if (s3Config.endpoint && !/^https?:\/\//i.test(s3Config.endpoint)) {
        return c.json({ success: false, message: 'Endpoint 必须是 http(s) 地址' }, 400);
    }
    await c.get('configManager').save({ s3: s3Config });
    return c.json({ success: true });
});

app.get('/api/admin/telegram', adminMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const telegram = config.telegram || {};
    return c.json({
        ...telegram,
        botToken: '',
        hasBotToken: !!telegram.botToken
    });
});

app.post('/api/admin/telegram', adminMiddleware, async (c) => {
    const telegramConfig = await c.req.json().catch(() => ({}));
    if (typeof telegramConfig !== 'object' || telegramConfig === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    await c.get('configManager').save({ telegram: telegramConfig });
    return c.json({ success: true });
});

app.post('/api/admin/maintenance', adminMiddleware, async (c) => {
    try {
        const result = await runMaintenance(c, { force: true });
        return c.json({ success: true, result });
    } catch (e) {
        return c.json({ success: false, message: e.message || '维护任务失败' }, 500);
    }
});

app.post('/api/admin/scan', adminMiddleware, async (c) => {
    let body = {};
    try { body = await c.req.json(); } catch (e) {}
    const userId = parseInt(body.userId, 10);
    const config = c.get('config');
    const storageType = body.storageType || config.storageMode;
    if (!Number.isInteger(userId)) return c.json({ success: false, message: 'User ID is required' }, 400);
    if (!storageType) return c.json({ success: false, message: '未指定存储类型且系统未配置默认存储' }, 400);

    const targetUser = await data.findUserById(c.get('db'), userId);
    if (!targetUser) return c.json({ success: false, message: '用户不存在' }, 404);

    let storageToScan;
    try {
        const tempConfig = { ...config, storageMode: storageType };
        storageToScan = initStorage(tempConfig, c.env);
    } catch (e) {
        return c.json({ success: false, message: `存储初始化失败: ${e.message}` }, 400);
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const log = async (msg) => { try { await writer.write(encoder.encode(msg + '\n')); } catch (e) {} };

    c.executionCtx.waitUntil((async () => {
        try {
            await data.scanStorageAndImport(c.get('db'), storageToScan, userId, storageType, log);
        } catch (e) {
            console.error('Scan import failed:', e);
            await log('扫描失败，请查看服务端日志。');
        } finally {
            try { await writer.close(); } catch (e) {}
        }
    })());

    return new Response(readable, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
});

app.post('/api/admin/add-user', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!/^[^\s/\\]{2,32}$/u.test(username)) {
        return c.json({ success: false, message: '用户名需为 2-32 个字符，且不能包含空格或斜杠' }, 400);
    }
    if (password.length < 6 || password.length > 256) {
        return c.json({ success: false, message: '密码长度需在 6-256 个字符之间' }, 400);
    }
    if (await data.findUserByName(c.get('db'), username)) {
        return c.json({ success: false, message: '用户已存在' }, 400);
    }

    const bcrypt = await import('bcryptjs');
    const created = await data.createUser(c.get('db'), username, bcrypt.hashSync(password, 10));
    if (created && created.id) {
        await data.createFolder(c.get('db'), '/', null, created.id);
    }
    return c.json({ success: true, id: created?.id });
});

app.post('/api/admin/change-password', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);
    if (newPassword.length < 6 || newPassword.length > 256) {
        return c.json({ success: false, message: '密码长度需在 6-256 个字符之间' }, 400);
    }
    if (!(await data.findUserById(c.get('db'), userId))) {
        return c.json({ success: false, message: '用户不存在' }, 404);
    }

    const bcrypt = await import('bcryptjs');
    await data.changeUserPassword(c.get('db'), userId, bcrypt.hashSync(newPassword, 10));
    await data.deleteAuthTokensForUser(c.get('db'), userId);
    return c.json({ success: true });
});

app.post('/api/admin/delete-user', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);
    if (userId === c.get('user').id) return c.json({ success: false, message: '不能删除当前登录账号' }, 400);

    try {
        const result = await data.deleteUserWithData(c.get('db'), c.get('storage'), userId);
        return c.json(result);
    } catch (e) {
        return c.json({ success: false, message: e.message || '删除失败' }, 400);
    }
});

app.post('/api/admin/set-quota', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);

    try {
        const result = await data.setMaxStorageForUser(c.get('db'), userId, body.maxBytes);
        if (!result.success) return c.json({ success: false, message: '用户不存在' }, 404);
        return c.json({ success: true });
    } catch (e) {
        return c.json({ success: false, message: e.message }, 400);
    }
});

app.get('/*', async (c) => {
    if (c.env.ASSETS) return toMutableResponse(await c.env.ASSETS.fetch(c.req.raw));
    return c.text('Not Found', 404);
});

export default {
    fetch: app.fetch,
    async scheduled(event, env, ctx) {
        console.log('[Cron] 开始执行定时清理任务...');
        const db = new Database(env.DB);
        const configManager = new ConfigManager(env.CONFIG_KV);
        const config = await configManager.load();
        
        ctx.waitUntil((async () => {
            try {
                await data.cleanupExpiredTokens(db);
                console.log('[Cron] Token 清理完成');
            } catch (e) {
                console.error('[Cron] Token 清理失败:', e);
            }
        })());

        ctx.waitUntil((async () => {
            try {
                let storage = null;
                if (config.storageMode) {
                     storage = initStorage(config, env);
                }
                
                if (storage) {
                    const retentionDays = Number(env.TRASH_RETENTION_DAYS) > 0 ? Number(env.TRASH_RETENTION_DAYS) : 30;
                    await data.cleanupTrash(db, storage, retentionDays);
                    console.log('[Cron] 回收站清理完成');
                }
            } catch (e) {
                console.error('[Cron] 回收站清理/存储初始化失败:', e);
            }
        })());
    }
};
