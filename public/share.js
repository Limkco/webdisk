// public/share.js - 公开分享页（文件 / 文件夹浏览、密码解锁、预览、下载统计）
(function () {
    'use strict';

    const token = decodeURIComponent(window.location.pathname.split('/').filter(Boolean).pop() || '');
    const app = document.getElementById('app');
    const previewModal = document.getElementById('previewModal');
    const previewTitle = document.getElementById('previewTitle');
    const previewContent = document.getElementById('previewContent');
    const previewDownload = document.getElementById('previewDownload');

    const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'];
    const VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v', 'ogv'];
    const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'];
    const TEXT_EXT = [
        'txt', 'md', 'markdown', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'html', 'htm', 'css', 'scss', 'less', 'json', 'xml', 'svg',
        'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'sql', 'yaml', 'yml', 'toml',
        'ini', 'conf', 'log', 'vue', 'kt', 'swift', 'lua', 'diff', 'patch', 'csv'
    ];
    const LANG_ALIASES = {
        h: 'c', hpp: 'cpp', cc: 'cpp', js: 'javascript', mjs: 'javascript', ts: 'typescript', py: 'python',
        rb: 'ruby', yml: 'yaml', sh: 'bash', zsh: 'bash', html: 'xml', htm: 'xml', svg: 'xml', md: 'markdown',
        conf: 'ini', log: 'plaintext', txt: 'plaintext', cs: 'csharp', rs: 'rust'
    };

    let currentFolder = new URLSearchParams(window.location.search).get('folder');

    function escapeHtml(text) {
        return String(text ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
        }[ch]));
    }

    function formatSize(bytes) {
        if (!bytes) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    function extOf(name) {
        return String(name || '').split('.').pop().toLowerCase();
    }

    function isSvgFile(name, mimetype) {
        const type = String(mimetype || '').split(';', 1)[0].trim().toLowerCase();
        return extOf(name) === 'svg' || type === 'image/svg+xml';
    }

    function isImagePreview(name, mimetype) {
        if (isSvgFile(name, mimetype)) return false;
        return IMAGE_EXT.includes(extOf(name)) || (mimetype || '').startsWith('image/');
    }

    function iconClass(name, mimetype) {
        const ext = extOf(name);
        if (IMAGE_EXT.includes(ext) || (mimetype || '').startsWith('image/')) return 'fa-file-image';
        if (VIDEO_EXT.includes(ext) || (mimetype || '').startsWith('video/')) return 'fa-file-video';
        if (AUDIO_EXT.includes(ext) || (mimetype || '').startsWith('audio/')) return 'fa-file-audio';
        if (ext === 'pdf' || mimetype === 'application/pdf') return 'fa-file-pdf';
        if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'fa-file-archive';
        if (TEXT_EXT.includes(ext) || (mimetype || '').startsWith('text/')) return 'fa-file-alt';
        return 'fa-file';
    }

    function expiryText(data) {
        if (!data.expiresAt) return '永久有效';
        const expires = new Date(data.expiresAt);
        return expires < new Date() ? '已过期' : '有效期至 ' + expires.toLocaleString();
    }

    function statsText(data) {
        let text = `访问 ${data.viewCount || 0} 次 · 已下载 ${data.downloadCount || 0} 次`;
        if (data.maxDownloads) text += ` / 上限 ${data.maxDownloads} 次`;
        return text;
    }

    function showError(message) {
        app.className = 'center';
        app.innerHTML = `<div class="share-card">
            <div class="file-icon"><i class="fas fa-exclamation-circle" style="color:#dc3545;"></i></div>
            <h2>无法访问</h2>
            <p class="info">${escapeHtml(message)}</p>
        </div>`;
    }

    // ---------------- 预览 ----------------
    async function buildPreview(name, mimetype, previewUrl) {
        const ext = extOf(name);
        if (isImagePreview(name, mimetype)) {
            return `<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(name)}">`;
        }
        if (VIDEO_EXT.includes(ext) || (mimetype || '').startsWith('video/')) {
            return `<video src="${escapeHtml(previewUrl)}" controls preload="metadata"></video>`;
        }
        if (AUDIO_EXT.includes(ext) || (mimetype || '').startsWith('audio/')) {
            return `<audio src="${escapeHtml(previewUrl)}" controls></audio>`;
        }
        if (ext === 'pdf' || mimetype === 'application/pdf') {
            return `<iframe src="${escapeHtml(previewUrl)}" title="${escapeHtml(name)}"></iframe>`;
        }
        if (TEXT_EXT.includes(ext) || (mimetype || '').startsWith('text/') || isSvgFile(name, mimetype)) {
            const res = await axios.get(previewUrl, { responseType: 'text', transformResponse: [(data) => data] });
            const text = typeof res.data === 'string' ? res.data : String(res.data ?? '');
            if (ext === 'md' || ext === 'markdown') {
                if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
                    return `<div class="markdown-body">${DOMPurify.sanitize(marked.parse(text))}</div>`;
                }
                return `<pre>${escapeHtml(text)}</pre>`;
            }
            if (typeof hljs !== 'undefined') {
                const language = LANG_ALIASES[ext] || ext;
                try {
                    const html = hljs.getLanguage(language)
                        ? hljs.highlight(text, { language, ignoreIllegals: true }).value
                        : hljs.highlightAuto(text).value;
                    return `<pre><code class="hljs">${html}</code></pre>`;
                } catch (e) {
                    return `<pre>${escapeHtml(text)}</pre>`;
                }
            }
            return `<pre>${escapeHtml(text)}</pre>`;
        }
        return '<p class="info">此文件不支持预览，请下载后查看。</p>';
    }

    function openPreviewModal(file, previewUrl, downloadUrl) {
        previewTitle.textContent = file.name;
        previewDownload.href = downloadUrl;
        previewContent.innerHTML = '<p class="info">正在加载预览...</p>';
        previewModal.classList.add('open');
        buildPreview(file.name, file.mimetype, previewUrl)
            .then(html => { previewContent.innerHTML = html; })
            .catch(e => { previewContent.innerHTML = `<p class="error">预览失败: ${escapeHtml(e.message)}</p>`; });
    }

    document.getElementById('closePreview').addEventListener('click', () => previewModal.classList.remove('open'));
    previewModal.addEventListener('click', (e) => { if (e.target === previewModal) previewModal.classList.remove('open'); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') previewModal.classList.remove('open'); });

    // ---------------- 密码解锁 ----------------
    function renderLocked(data) {
        app.className = 'center';
        app.innerHTML = `<div class="share-card">
            <div class="file-icon"><i class="fas fa-lock" style="color:#ffc107;"></i></div>
            <h2>${escapeHtml(data.name)}</h2>
            <p class="info">此分享内容受密码保护，请输入提取密码。</p>
            <form id="unlockForm">
                <input type="password" id="sharePassword" placeholder="请输入提取密码" required autofocus>
                <button type="submit" class="download-btn"><i class="fas fa-unlock"></i>解锁</button>
            </form>
            <p class="error" id="unlockError"></p>
        </div>`;

        document.getElementById('unlockForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const password = document.getElementById('sharePassword').value;
            const errorEl = document.getElementById('unlockError');
            errorEl.textContent = '';
            try {
                await axios.post(`/api/public/share/${encodeURIComponent(token)}/auth`, { password });
                load(currentFolder);
            } catch (err) {
                errorEl.textContent = err.response?.data?.message || '密码错误';
            }
        });
    }

    // ---------------- 单文件 ----------------
    async function renderFile(data) {
        app.className = 'center';
        const limitReached = data.remaining !== null && data.remaining !== undefined && data.remaining <= 0;
        app.innerHTML = `<div class="share-card">
            <div class="file-icon"><i class="fas ${iconClass(data.name, data.mimetype)}"></i></div>
            <h2>${escapeHtml(data.name)}</h2>
            <p class="info">${formatSize(data.size)}${data.date ? ' · ' + new Date(data.date).toLocaleString() : ''}</p>
            <p class="info">${escapeHtml(expiryText(data))}</p>
            <p class="info">${escapeHtml(statsText(data))}</p>
            ${limitReached
                ? '<span class="download-btn disabled"><i class="fas fa-ban"></i>下载次数已达上限</span>'
                : `<a href="${escapeHtml(data.downloadUrl)}" class="download-btn"><i class="fas fa-download"></i>下载文件</a>`}
            <div class="preview-box" id="previewBox"></div>
        </div>`;

        const box = document.getElementById('previewBox');
        try {
            box.innerHTML = await buildPreview(data.name, data.mimetype, data.previewUrl);
        } catch (e) {
            box.innerHTML = `<p class="error">预览失败: ${escapeHtml(e.message)}</p>`;
        }
    }

    // ---------------- 文件夹 ----------------
    function renderFolder(data) {
        app.className = 'page';
        const path = data.path || [];
        const crumbs = path.map((part, index) => (
            index < path.length - 1
                ? `<a href="#" data-folder="${part.id}">${escapeHtml(part.name)}</a><span>/</span>`
                : `<span>${escapeHtml(part.name)}</span>`
        )).join('');

        const foldersHtml = (data.folders || []).map(folder => `
            <a class="item-card" href="#" data-folder="${folder.id}">
                <div class="item-icon"><i class="fas fa-folder"></i></div>
                <div class="item-name" title="${escapeHtml(folder.name)}">${escapeHtml(folder.name)}</div>
            </a>`).join('');

        const filesHtml = (data.files || []).map(file => {
            const ext = extOf(file.name);
            let icon;
            if (isImagePreview(file.name, file.mimetype)) {
                icon = `<img src="/share/preview/${escapeHtml(token)}/${encodeURIComponent(file.id)}" alt="" loading="lazy">`;
            } else if (VIDEO_EXT.includes(ext) || (file.mimetype || '').startsWith('video/')) {
                icon = `<video src="/share/preview/${escapeHtml(token)}/${encodeURIComponent(file.id)}#t=0.1" preload="metadata" muted></video>`;
            } else {
                icon = `<i class="fas ${iconClass(file.name, file.mimetype)}"></i>`;
            }
            return `
            <div class="item-card" data-file-id="${escapeHtml(file.id)}">
                <div class="item-icon">${icon}</div>
                <div class="item-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
                <div class="item-meta">${formatSize(file.size)}</div>
            </div>`;
        }).join('');

        app.innerHTML = `
            <div class="header">
                <h1><i class="fas fa-folder-open" style="color:#ffc107;"></i><span>${escapeHtml(data.name)}</span></h1>
                <a href="${escapeHtml(data.zipUrl)}" class="download-btn" style="margin-top:0;"><i class="fas fa-file-archive"></i>打包下载</a>
            </div>
            <div class="breadcrumb">${crumbs}</div>
            <p class="info" style="margin-bottom:14px;">${escapeHtml(expiryText(data))} · ${escapeHtml(statsText(data))}</p>
            ${(data.folders && data.folders.length) || (data.files && data.files.length)
                ? `<div class="item-grid">${foldersHtml}${filesHtml}</div>`
                : '<div class="empty">这个文件夹是空的。</div>'}`;

        app.querySelectorAll('[data-folder]').forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                load(link.dataset.folder);
            });
        });

        const fileMap = new Map((data.files || []).map(file => [String(file.id), file]));
        app.querySelectorAll('[data-file-id]').forEach(card => {
            card.addEventListener('click', () => {
                const file = fileMap.get(card.dataset.fileId);
                if (!file) return;
                const id = encodeURIComponent(file.id);
                openPreviewModal(file, `/share/preview/${token}/${id}`, `/share/download/${token}/${id}`);
            });
        });
    }

    // ---------------- 入口 ----------------
    async function load(folderId) {
        if (!token) return showError('分享链接无效');
        const url = `/api/public/share/${encodeURIComponent(token)}` + (folderId ? `?folder=${encodeURIComponent(folderId)}` : '');
        try {
            const res = await axios.get(url);
            const data = res.data;
            if (data.isLocked) return renderLocked(data);

            if (data.type === 'file') {
                currentFolder = null;
                await renderFile(data);
            } else {
                currentFolder = String(data.folderId);
                renderFolder(data);
                const next = new URL(window.location.href);
                next.searchParams.set('folder', currentFolder);
                window.history.replaceState({}, '', next);
            }
        } catch (e) {
            const status = e.response?.status;
            if (status === 404) return showError(e.response?.data?.message || '分享不存在或已过期');
            if (status === 403) return showError(e.response?.data?.message || '该内容不在分享范围内');
            return showError('加载失败: ' + (e.response?.data?.message || e.message));
        }
    }

    load(currentFolder);
})();
