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
        const checkSaveStatusBtn = document.getElementById('checkSaveStatusBtn');
        const pendingSaveKey = `webdisk.pending-file-save:${fileId || ''}`;
        let permissionsLoaded = false;
        let canRead = false;
        let canWrite = false;
        let fileLoaded = false;
        let expectedEtag = null;
        let saveRequestInFlight = false;
        let statusPollingOperationId = '';
        let pendingSaveOperationId = '';
        try { pendingSaveOperationId = sessionStorage.getItem(pendingSaveKey) || ''; } catch (e) { /* storage may be disabled */ }

        function persistPendingSaveOperation(operationId) {
            pendingSaveOperationId = operationId || '';
            try {
                if (pendingSaveOperationId) sessionStorage.setItem(pendingSaveKey, pendingSaveOperationId);
                else sessionStorage.removeItem(pendingSaveKey);
            } catch (e) { /* operation status is still available in this editor tab */ }
            if (checkSaveStatusBtn) checkSaveStatusBtn.style.display = pendingSaveOperationId ? '' : 'none';
            updatePermissionControls();
        }

        function updatePermissionControls() {
            if (previewBtn) previewBtn.style.display = permissionsLoaded && canRead ? '' : 'none';
            if (versionsBtn) versionsBtn.style.display = permissionsLoaded && canRead ? '' : 'none';
            if (saveBtn) {
                saveBtn.style.display = permissionsLoaded && canWrite ? '' : 'none';
                saveBtn.disabled = !(permissionsLoaded && canWrite && fileLoaded)
                    || saveRequestInFlight || !!pendingSaveOperationId;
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
                expectedEtag = res.headers?.etag || res.headers?.ETag || null;
                fileLoaded = true;
                loadingOverlay.style.display = 'none';
                updatePermissionControls();
                if (pendingSaveOperationId) {
                    showStatus(`检测到未确认的保存操作 ${pendingSaveOperationId}，正在查询状态...`);
                    void pollSaveOperationStatus(pendingSaveOperationId);
                } else {
                    showStatus('文件已加载');
                }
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
                expectedEtag = res.headers?.etag || res.headers?.ETag || null;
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

        function resetSaveButton() {
            saveBtn.innerHTML = '<i class="fas fa-save"></i> 保存 (Ctrl+S)';
            updatePermissionControls();
        }

        function finishSaveOperation(status, submittedOperationId) {
            const operationId = status.operationId || submittedOperationId;
            if (status.state === 'committed') {
                persistPendingSaveOperation('');
                expectedEtag = status.etag || expectedEtag;
                const wasOtherOperation = operationId !== submittedOperationId;
                showStatus(wasOtherOperation
                    ? `另一项保存操作 ${operationId} 已完成；请检查当前文本后再保存。`
                    : `保存已确认！${new Date().toLocaleTimeString()}`);
                saveBtn.innerHTML = '<i class="fas fa-check"></i> 已保存';
                if (versionsPanel.style.display === 'block') loadVersions();
                setTimeout(() => {
                    if (!pendingSaveOperationId && !saveRequestInFlight) resetSaveButton();
                }, 1500);
                return true;
            }
            if (status.state === 'rolled_back') {
                persistPendingSaveOperation('');
                showStatus(`${status.message || '保存未提交，原文件保持不变。'}${operationId ? `（${operationId}）` : ''}`);
                resetSaveButton();
                return true;
            }
            if (status.state === 'resolved_uncertain') {
                persistPendingSaveOperation('');
                showStatus(`${status.message || '管理员已完成人工核查。'} 可开始新的保存。`);
                resetSaveButton();
                return true;
            }
            if (status.state === 'uncertain') {
                persistPendingSaveOperation(operationId);
                saveBtn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> 等待核查';
                showStatus(`${status.message || '保存结果不确定。'} 操作 ID：${operationId}`);
                return true;
            }
            return false;
        }

        async function pollSaveOperationStatus(operationId, { submittedOperationId = operationId, waitMs = 30000 } = {}) {
            if (!operationId || statusPollingOperationId === operationId) return;
            statusPollingOperationId = operationId;
            persistPendingSaveOperation(operationId);
            if (checkSaveStatusBtn) checkSaveStatusBtn.style.display = 'none';
            saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 确认保存...';
            const deadline = Date.now() + waitMs;
            try {
                while (Date.now() < deadline) {
                    try {
                        const res = await axios.get(`/api/file/save/status/${encodeURIComponent(operationId)}`);
                        const status = res.data || {};
                        if (finishSaveOperation(status, submittedOperationId)) return;
                        showStatus(`${status.message || '保存仍在恢复中。'} 操作 ID：${operationId}`);
                    } catch (error) {
                        const statusCode = Number(error.response?.status || 0);
                        if (statusCode !== 404 && statusCode !== 0 && statusCode < 500) {
                            showStatus(`无法查询保存状态：${error.response?.data?.message || error.message}（操作 ID：${operationId}）`);
                            break;
                        }
                    }
                    await new Promise(resolve => setTimeout(resolve, 1500));
                }
                if (pendingSaveOperationId === operationId) {
                    showStatus(`保存结果仍待确认；请勿重复提交，稍后可重查。操作 ID：${operationId}`);
                    if (checkSaveStatusBtn) checkSaveStatusBtn.style.display = '';
                    saveBtn.innerHTML = '<i class="fas fa-hourglass-half"></i> 待确认';
                }
            } finally {
                statusPollingOperationId = '';
                updatePermissionControls();
            }
        }

        if (checkSaveStatusBtn) {
            checkSaveStatusBtn.addEventListener('click', () => {
                if (pendingSaveOperationId) void pollSaveOperationStatus(pendingSaveOperationId);
            });
        }

        // 4. 保存文件。The client-generated ID is persisted before POST so a lost HTTP
        // response can still be reconciled without accidentally submitting the edit twice.
        async function saveFile() {
            if (!permissionsLoaded || !canWrite) return alert('当前账号没有写入权限');
            if (!fileLoaded || saveBtn.disabled || pendingSaveOperationId || saveRequestInFlight) return;

            const operationId = crypto.randomUUID();
            const content = editorEl.value;
            saveRequestInFlight = true;
            persistPendingSaveOperation(operationId);
            saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 保存中...';
            showStatus(`正在保存... 操作 ID：${operationId}`);

            const payload = { id: fileId, content, operationId };
            if (expectedEtag) payload.expectedEtag = expectedEtag;
            const processSaveResponse = async response => {
                const result = response.data || {};
                if (!result.success) throw new Error(result.message || '保存失败');

                const responseOperationId = result.operationId || operationId;
                if (result.state === 'committed' && !result.pending && !result.uncertain) {
                    finishSaveOperation({
                        state: 'committed',
                        operationId: responseOperationId,
                        etag: response.headers?.etag || response.headers?.ETag || null
                    }, operationId);
                } else {
                    await pollSaveOperationStatus(responseOperationId, { submittedOperationId: operationId });
                }
            };

            try {
                const res = await axios.post('/api/file/save', payload);
                await processSaveResponse(res);
            } catch (err) {
                console.error(err);
                const responseOperationId = err.response?.data?.operationId;
                const statusCode = Number(err.response?.status || 0);
                if (responseOperationId || !err.response || statusCode >= 500) {
                    let operationToCheck = responseOperationId || operationId;
                    if (!responseOperationId && (!err.response || statusCode >= 500)) {
                        // A response may be lost before the server creates its journal row. One
                        // exact replay with the same operation ID either starts the save or
                        // returns the existing operation; the backend guarantees no duplicate write.
                        try {
                            const retryResponse = await axios.post('/api/file/save', payload);
                            await processSaveResponse(retryResponse);
                            return;
                        } catch (retryError) {
                            operationToCheck = retryError.response?.data?.operationId || operationToCheck;
                        }
                    }
                    persistPendingSaveOperation(operationToCheck);
                    await pollSaveOperationStatus(operationToCheck, { submittedOperationId: operationId });
                } else {
                    persistPendingSaveOperation('');
                    resetSaveButton();
                    alert('保存失败: ' + (err.response?.data?.message || err.message));
                    showStatus('保存失败；当前编辑文本仍保留在页面中。');
                }
            } finally {
                saveRequestInFlight = false;
                updatePermissionControls();
                if (!pendingSaveOperationId && saveBtn.innerHTML.includes('fa-spinner')) resetSaveButton();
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
