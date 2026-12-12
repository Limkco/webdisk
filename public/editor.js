        const urlParams = new URLSearchParams(window.location.search);
        const fileId = urlParams.get('id'); // message_id
        const fileName = urlParams.get('name') || '未命名文件';

        const fileNameEl = document.getElementById('fileName');
        const editorEl = document.getElementById('editor');
        const previewEl = document.getElementById('preview');
        const saveBtn = document.getElementById('saveBtn');
        const previewBtn = document.getElementById('previewBtn');
        const versionsBtn = document.getElementById('versionsBtn');
        const versionsPanel = document.getElementById('versions-panel');
        const versionsList = document.getElementById('versionsList');
        const loadingOverlay = document.getElementById('loading-overlay');
        const statusMsg = document.getElementById('statusMsg');
        let permissionsLoaded = false;
        let canRead = false;
        let canWrite = false;
        let fileLoaded = false;

        function updatePermissionControls() {
            if (previewBtn) previewBtn.style.display = permissionsLoaded && canRead ? '' : 'none';
            if (versionsBtn) versionsBtn.style.display = permissionsLoaded && canRead ? '' : 'none';
            if (saveBtn) {
                saveBtn.style.display = permissionsLoaded && canWrite ? '' : 'none';
                saveBtn.disabled = !(permissionsLoaded && canWrite && fileLoaded);
            }
        }

        updatePermissionControls();
        axios.get('/api/user/me').then(response => {
            const user = response.data || {};
            const permissions = user.permissions || {};
            canRead = !!user.isAdmin || permissions.storageRead === true;
            canWrite = !!user.isAdmin || permissions.write === true;
            permissionsLoaded = true;
            updatePermissionControls();
        }).catch(() => {
            permissionsLoaded = true;
            updatePermissionControls();
        });

        const ext = (fileName.split('.').pop() || '').toLowerCase();
        const isMarkdown = ext === 'md' || ext === 'markdown';
        const LANG_ALIASES = {
            h: 'c', hpp: 'cpp', cc: 'cpp', js: 'javascript', mjs: 'javascript', ts: 'typescript',
            py: 'python', rb: 'ruby', yml: 'yaml', sh: 'bash', zsh: 'bash', html: 'xml', htm: 'xml',
            svg: 'xml', md: 'markdown', conf: 'ini', log: 'plaintext', txt: 'plaintext', cs: 'csharp', rs: 'rust'
        };

        fileNameEl.textContent = fileName;
        document.title = `编辑 - ${fileName}`;

        function escapeHtml(text) {
            return String(text ?? '').replace(/[&<>"']/g, ch => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
            }[ch]));
        }

        // 1. 加载文件内容
        if (fileId) {
            axios.get(`/download/proxy/${encodeURIComponent(fileId)}`, {
                responseType: 'text',
                transformResponse: [(data) => data],
                // 防止缓存
                headers: { 'Cache-Control': 'no-cache' }
            })
            .then(res => {
                // 如果返回的是 JSON 错误对象 (比如 404/500 但 axios 视为成功 text)
                if (typeof res.data === 'object') {
                    throw new Error('获取内容失败，可能是非文本文件');
                }
                editorEl.value = res.data;
                fileLoaded = true;
                loadingOverlay.style.display = 'none';
                updatePermissionControls();
                showStatus('文件已加载');
            })
            .catch(err => {
                loadingOverlay.innerHTML = `<span style="color:red">无法加载文件: ${escapeHtml(err.response?.data?.message || err.message)}<br>请确认这是否是一个文本文件。</span>`;
                console.error(err);
            });
        } else {
            loadingOverlay.innerHTML = '<span style="color:red">无效的文件 ID</span>';
        }

        // 2. 阅读视图：代码高亮 / Markdown 渲染
        let previewing = false;

        function renderPreview() {
            const text = editorEl.value;
            if (isMarkdown && typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
                previewEl.innerHTML = `<div class="markdown-body">${DOMPurify.sanitize(marked.parse(text))}</div>`;
                return;
            }
            if (typeof hljs === 'undefined') {
                previewEl.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
                return;
            }
            const language = LANG_ALIASES[ext] || ext;
            try {
                const html = hljs.getLanguage(language)
                    ? hljs.highlight(text, { language, ignoreIllegals: true }).value
                    : hljs.highlightAuto(text).value;
                previewEl.innerHTML = `<pre><code class="hljs">${html}</code></pre>`;
            } catch (e) {
                previewEl.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
            }
        }

        function togglePreview() {
            previewing = !previewing;
            if (previewing) renderPreview();
            previewEl.style.display = previewing ? 'block' : 'none';
            editorEl.style.visibility = previewing ? 'hidden' : 'visible';
            previewBtn.classList.toggle('btn-active', previewing);
            previewBtn.innerHTML = previewing
                ? '<i class="fas fa-edit"></i> 编辑'
                : '<i class="fas fa-eye"></i> 预览';
        }

        previewBtn.addEventListener('click', togglePreview);

        // 3. 历史版本
        async function loadVersions() {
            if (!canRead) return;
            versionsList.innerHTML = '<div class="version-item">加载中...</div>';
            try {
                const res = await axios.get(`/api/file/versions?messageId=${encodeURIComponent(fileId)}`);
                const versions = res.data.versions || [];
                if (versions.length === 0) {
                    versionsList.innerHTML = '<div class="version-item">暂无历史版本。每次保存时，覆盖前的内容会自动出现在这里。</div>';
                    return;
                }
                versionsList.innerHTML = '';
                versions.forEach((version, index) => {
                    const item = document.createElement('div');
                    item.className = 'version-item';
                    item.innerHTML = `
                        <div>版本 ${versions.length - index} · ${formatSize(version.size)}</div>
                        <div class="meta">${new Date(version.createdAt).toLocaleString()}</div>`;
                    const download = document.createElement('button');
                    download.className = 'download';
                    download.textContent = '下载';
                    download.addEventListener('click', () => {
                        window.open(`/api/file/version/download?messageId=${encodeURIComponent(fileId)}&versionId=${version.id}`, '_blank');
                    });
                    item.appendChild(download);
                    if (canWrite) {
                        const restore = document.createElement('button');
                        restore.className = 'restore';
                        restore.textContent = '恢复';
                        restore.addEventListener('click', () => restoreVersion(version.id));
                        item.appendChild(restore);
                    }
                    versionsList.appendChild(item);
                });
            } catch (e) {
                versionsList.innerHTML = `<div class="version-item" style="color:#dc3545;">加载失败: ${escapeHtml(e.response?.data?.message || e.message)}</div>`;
            }
        }

        async function restoreVersion(versionId) {
            if (!canWrite) return alert('当前账号没有写入权限');
            if (!confirm('确定恢复到此版本？当前内容会作为新版本保留。')) return;
            try {
                await axios.post('/api/file/version/restore', { messageId: fileId, versionId });
                const res = await axios.get(`/download/proxy/${encodeURIComponent(fileId)}`, {
                    responseType: 'text',
                    transformResponse: [(data) => data],
                    headers: { 'Cache-Control': 'no-cache' }
                });
                editorEl.value = res.data;
                if (previewing) renderPreview();
                showStatus('已恢复到所选版本');
                loadVersions();
            } catch (e) {
                alert('恢复失败: ' + (e.response?.data?.message || e.message));
            }
        }

        versionsBtn.addEventListener('click', () => {
            const open = versionsPanel.style.display !== 'block';
            versionsPanel.style.display = open ? 'block' : 'none';
            versionsBtn.classList.toggle('btn-active', open);
            if (open) loadVersions();
        });

        // 4. 保存文件
        async function saveFile() {
            if (!permissionsLoaded || !canWrite) return alert('当前账号没有写入权限');
            if (!fileLoaded || saveBtn.disabled) return;

            saveBtn.disabled = true;
            saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 保存中...';
            showStatus('正在保存...');

            const content = editorEl.value;

            try {
                const res = await axios.post('/api/file/save', {
                    id: fileId,
                    content: content
                });

                if (res.data.success) {
                    showStatus('保存成功！' + new Date().toLocaleTimeString());
                    // 短暂提示成功
                    const originalBtnContent = '<i class="fas fa-check"></i> 已保存';
                    saveBtn.innerHTML = originalBtnContent;
                    if (versionsPanel.style.display === 'block') loadVersions();
                    setTimeout(() => {
                        saveBtn.innerHTML = '<i class="fas fa-save"></i> 保存 (Ctrl+S)';
                        saveBtn.disabled = false;
                    }, 1500);
                } else {
                    throw new Error(res.data.message);
                }
            } catch (err) {
                console.error(err);
                alert('保存失败: ' + (err.response?.data?.message || err.message));
                saveBtn.innerHTML = '<i class="fas fa-save"></i> 保存 (Ctrl+S)';
                saveBtn.disabled = false;
                showStatus('保存失败');
            }
        }

        saveBtn.addEventListener('click', saveFile);

        // 5. 快捷键支持 (Ctrl+S)
        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                e.preventDefault();
                saveFile();
            }
        });

        function showStatus(msg) {
            statusMsg.textContent = msg;
        }

        function formatSize(bytes) {
            if (!bytes) return '0 B';
            const k = 1024;
            const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
            const i = Math.floor(Math.log(bytes) / Math.log(k));
            return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
        }

        // 关闭按钮（不使用内联 onclick）
        const closeBtn = document.getElementById('closeBtn');
        if (closeBtn) closeBtn.addEventListener('click', () => window.close());
