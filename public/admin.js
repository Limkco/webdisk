    document.addEventListener('DOMContentLoaded', () => {
        loadSettings();
    });

    const storageSelect = document.getElementById('storageModeSelect');
    const webdavSection = document.getElementById('webdavSection');
    const s3Section = document.getElementById('s3Section');
    const telegramSection = document.getElementById('telegramSection');
    const currentModeLabel = document.getElementById('currentModeLabel');

    // 存储当前用户列表数据，用于切换选择时自动填充配额
    let cachedUsers = [];

    storageSelect.addEventListener('change', updateUI);

    // 监听用户选择变化，自动填入当前配额
    document.getElementById('quotaUserSelect').addEventListener('change', function() {
        const userId = this.value;
        const user = cachedUsers.find(u => u.id == userId);
        if (user) {
            const gb = user.max_storage_bytes === 0 ? 0 : (user.max_storage_bytes / (1024 * 1024 * 1024));
            // 保留最多2位小数，如果是整数则不显示小数
            document.getElementById('quotaValue').value = Math.round(gb * 100) / 100;
        }
    });

    function updateUI() {
        const mode = storageSelect.value;
        webdavSection.style.display = mode === 'webdav' ? 'block' : 'none';
        s3Section.style.display = mode === 's3' ? 'block' : 'none';
        telegramSection.style.display = mode === 'telegram' ? 'block' : 'none';
        const r2Hint = document.getElementById('r2Hint');
        if (r2Hint) r2Hint.style.display = mode === 'r2' ? 'block' : 'none';
    }

    function showMsg(text, type = 'success') {
        const el = document.getElementById('statusMsg');
        el.textContent = text;
        el.className = `status-msg ${type === 'success' ? 'msg-success' : 'msg-error'}`;
        el.style.display = 'block';
        setTimeout(() => el.style.display = 'none', 3000);
    }

    function getModeName(mode) {
        const map = {
            's3': 'S3 兼容存储',
            'webdav': 'WebDAV',
            'telegram': 'Telegram Bot',
            'r2': 'Cloudflare R2'
        };
        return map[mode] || '未知';
    }

    async function loadSettings() {
        try {
            // 加载当前存储模式
            try {
                const res = await axios.get('/api/admin/storage-mode');
                const mode = res.data.mode;
                const r2Option = document.getElementById('r2Option');
                if (r2Option) {
                    r2Option.disabled = !res.data.r2Bound;
                    r2Option.textContent = res.data.r2Bound ? 'Cloudflare R2' : 'Cloudflare R2 (未绑定 R2 存储桶)';
                }
                if (mode) {
                    storageSelect.value = mode;
                    currentModeLabel.textContent = `(当前: ${getModeName(mode)})`;
                    updateUI();
                }
            } catch(e) {}

            // 加载 S3 配置
            try {
                const res = await axios.get('/api/admin/s3');
                const s3 = res.data.s3 || {};
                document.getElementById('s3Endpoint').value = s3.endpoint || '';
                document.getElementById('s3Region').value = s3.region || '';
                document.getElementById('s3Bucket').value = s3.bucketName || '';
                document.getElementById('s3AccessKey').value = s3.accessKeyId || '';
                document.getElementById('s3PublicUrl').value = s3.publicUrl || '';
                const s3Secret = document.getElementById('s3SecretKey');
                s3Secret.value = '';
                s3Secret.placeholder = s3.hasSecretAccessKey ? '已保存，留空则保持不变' : '';
            } catch(e) {}

            // 加载 WebDAV 配置
            try {
                const res = await axios.get('/api/admin/webdav');
                let dav = res.data;
                if(Array.isArray(dav)) dav = dav[0] || {};
                document.getElementById('webdavEndpoint').value = dav.endpoint || '';
                document.getElementById('webdavUser').value = dav.username || '';
                const davPass = document.getElementById('webdavPass');
                davPass.value = '';
                davPass.placeholder = dav.hasPassword ? '已保存，留空则保持不变' : '可选';
            } catch(e) {}

            // [新增] 加载 Telegram 配置
            try {
                const res = await axios.get('/api/admin/telegram');
                const tg = res.data || {};
                const tgToken = document.getElementById('tgBotToken');
                tgToken.value = '';
                tgToken.dataset.hasValue = tg.hasBotToken ? '1' : '0';
                tgToken.placeholder = tg.hasBotToken ? '已保存，留空则保持不变' : '';
                document.getElementById('tgChatId').value = tg.chatId || '';
            } catch(e) {}

            // 加载用户列表
            await loadUsers();

            // 第二梯队功能
            if (typeof loadStorageSources === 'function') { loadStorageSources(); loadStorageModeSummary(); }
            if (typeof loadRecordingSwitches === 'function') loadRecordingSwitches();
            if (typeof loadRegistrationSwitch === 'function') loadRegistrationSwitch();
            loadInvites();
            loadMetrics();
            loadAudit();

        } catch (e) {
            console.error(e);
            showMsg('加载部分配置失败，请检查控制台', 'error');
        }
    }

    async function saveStorageMode() {
        const mode = storageSelect.value;
        if (!mode) return showMsg('请选择一个存储模式', 'error');
        try {
            await axios.post('/api/admin/storage-mode', { mode });
            showMsg('存储模式已切换为: ' + mode);
            
            // 更新显示的标签
            currentModeLabel.textContent = `(当前: ${getModeName(mode)})`;
            updateUI();
        } catch (e) { showMsg('保存失败', 'error'); }
    }

    async function saveWebDAV() {
        const config = {
            endpoint: document.getElementById('webdavEndpoint').value.trim(),
            username: document.getElementById('webdavUser').value.trim(),
            password: document.getElementById('webdavPass').value.trim()
        };
        if(!config.endpoint) return showMsg('Endpoint 必填', 'error');
        try {
            await axios.post('/api/admin/webdav', config);
            showMsg('WebDAV 配置已保存');
        } catch (e) { showMsg('保存失败', 'error'); }
    }

    async function saveS3() {
        const config = {
            endpoint: document.getElementById('s3Endpoint').value.trim(),
            region: document.getElementById('s3Region').value.trim(),
            bucketName: document.getElementById('s3Bucket').value.trim(),
            accessKeyId: document.getElementById('s3AccessKey').value.trim(),
            secretAccessKey: document.getElementById('s3SecretKey').value.trim(),
            publicUrl: document.getElementById('s3PublicUrl').value.trim()
        };
        try {
            await axios.post('/api/admin/s3', config);
            showMsg('S3 配置已保存');
        } catch (e) { showMsg('保存失败', 'error'); }
    }

    async function saveTelegram() {
        const config = {
            botToken: document.getElementById('tgBotToken').value.trim(),
            chatId: document.getElementById('tgChatId').value.trim()
        };
        const hasSavedToken = document.getElementById('tgBotToken').dataset.hasValue === '1';
        if((!config.botToken && !hasSavedToken) || !config.chatId) return showMsg('Bot Token 和 Chat ID 必填', 'error');
        
        try {
            await axios.post('/api/admin/telegram', config);
            showMsg('Telegram 配置已保存');
        } catch (e) { 
            showMsg('保存失败: ' + (e.response?.data?.message || e.message), 'error'); 
        }
    }

    async function loadUsers() {
        const listEl = document.getElementById('userList');
        const quotaSel = document.getElementById('quotaUserSelect');
        const scanSel = document.getElementById('scanUserSelect');
        document.getElementById('reconcileUserSelect').innerHTML = '';
        document.getElementById('metricsUserSelect').innerHTML = '<option value="">全部用户</option>';
        document.getElementById('auditUserSelect').innerHTML = '<option value="">全部用户</option>';
        
        try {
            const res = await axios.get('/api/admin/users-with-quota');
            const users = res.data.users || [];
            cachedUsers = users; // 缓存用户列表供配额换算使用
            
            listEl.innerHTML = '';
            quotaSel.innerHTML = '<option value="">-- 选择用户 --</option>';
            scanSel.innerHTML = '';

            users.forEach(u => {
                // 全部使用 DOM API / textContent 渲染，避免用户名注入 HTML
                const div = document.createElement('div');
                div.className = 'user-list-item';

                const info = document.createElement('div');
                info.className = 'user-info';

                const nameEl = document.createElement('strong');
                nameEl.textContent = u.username;
                info.appendChild(nameEl);

                const badge = document.createElement('span');
                badge.className = u.is_admin ? 'badge badge-admin' : 'badge';
                badge.textContent = u.is_admin ? '管理员' : '用户';
                info.appendChild(badge);

                const usage = document.createElement('span');
                usage.style.fontSize = '0.8rem';
                usage.style.color = '#999';
                usage.textContent = `已用: ${formatSize(u.used_storage_bytes)} / 配额: ${u.max_storage_bytes == 0 ? '无限' : formatSize(u.max_storage_bytes)}`;
                info.appendChild(usage);
                div.appendChild(info);

                const actions = document.createElement('div');

                const pwBtn = document.createElement('button');
                pwBtn.className = 'btn warning-btn';
                pwBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;';
                pwBtn.innerHTML = '<i class="fas fa-key"></i> 修改密码';
                pwBtn.addEventListener('click', () => changePassword(u.id, u.username));
                actions.appendChild(pwBtn);

                const kickBtn = document.createElement('button');
                kickBtn.className = 'btn';
                kickBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;background:#6c757d;color:#fff;';
                kickBtn.innerHTML = '<i class="fas fa-sign-out-alt"></i> 强制下线';
                kickBtn.addEventListener('click', () => revokeSessions(u.id, u.username));
                actions.appendChild(kickBtn);

                if (!u.is_admin) {
                    const delBtn = document.createElement('button');
                    delBtn.className = 'btn danger-btn';
                    delBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;';
                    delBtn.innerHTML = '<i class="fas fa-trash"></i> 删除';
                    delBtn.addEventListener('click', () => delUser(u.id));
                    actions.appendChild(delBtn);
                }

                div.appendChild(actions);
                listEl.appendChild(div);

                // 填充下拉框
                const op = new Option(u.username, u.id);
                quotaSel.add(op.cloneNode(true));
                scanSel.add(op);
                document.getElementById('reconcileUserSelect').add(op.cloneNode(true));
                document.getElementById('metricsUserSelect').add(op.cloneNode(true));
                document.getElementById('auditUserSelect').add(op.cloneNode(true));
            });
        } catch (e) { listEl.textContent = '加载用户列表失败'; }
    }

    async function addUser() {
        const u = document.getElementById('newUsername').value;
        const p = document.getElementById('newPassword').value;
        if(!u || !p) return showMsg('请输入用户名和密码', 'error');
        try {
            await axios.post('/api/admin/add-user', { username: u, password: p });
            showMsg('用户添加成功');
            loadUsers();
            document.getElementById('newUsername').value = '';
            document.getElementById('newPassword').value = '';
        } catch (e) { showMsg('添加失败: ' + (e.response?.data?.message || e.message), 'error'); }
    }

    async function changePassword(id, username) {
        const newPass = prompt(`请输入用户 "${username}" 的新密码:`);
        if (newPass === null) return; // Cancelled
        if (!newPass.trim()) return showMsg('密码不能为空', 'error');

        try {
            await axios.post('/api/admin/change-password', { userId: id, newPassword: newPass });
            showMsg(`用户 ${username} 密码已修改`);
        } catch (e) {
            showMsg('修改失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function delUser(id) {
        if(!confirm('确定要删除该用户吗？该用户的全部文件、分享链接、历史版本与存储对象都会被删除，且无法撤销。')) return;
        try {
            await axios.post('/api/admin/delete-user', { userId: id });
            showMsg('用户已删除');
            loadUsers();
        } catch(e) { showMsg('删除失败', 'error'); }
    }

    async function setQuota() {
        const uid = document.getElementById('quotaUserSelect').value;
        const limitGB = document.getElementById('quotaValue').value;
        if(!uid) return showMsg('请选择用户', 'error');
        
        // 转换 GB 为 Bytes (1 GB = 1024 * 1024 * 1024 Bytes)
        // 如果输入为 0 或空，则设为 0（无限）
        let maxBytes = 0;
        if (limitGB && parseFloat(limitGB) > 0) {
            maxBytes = Math.floor(parseFloat(limitGB) * 1024 * 1024 * 1024);
        }

        try {
            await axios.post('/api/admin/set-quota', { userId: uid, maxBytes: maxBytes });
            showMsg('配额已更新');
            loadUsers();
        } catch(e) { showMsg('设置失败', 'error'); }
    }

    async function scanStorage() {
        const uid = document.getElementById('scanUserSelect').value;
        if(!uid) return;
        const logEl = document.getElementById('scanLog');
        logEl.style.display = 'block';
        logEl.textContent = '正在发起扫描...\n';
        
        try {
            const response = await fetch('/api/admin/scan', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ userId: uid })
            });
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            
            while(true) {
                const { done, value } = await reader.read();
                if(done) break;
                const text = decoder.decode(value);
                logEl.textContent += text;
                logEl.scrollTop = logEl.scrollHeight;
            }
        } catch(e) {
            logEl.textContent += `\n扫描出错: ${e.message}`;
        }
    }

    function formatSize(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    // =========================================================================
    // 事件委托：替代页面里的内联 on* 属性，使 CSP 可以去掉 script-src 'unsafe-inline'
    //   data-action       要调用的全局函数名（或下面的内置动作）
    //   data-arg          传给函数的参数
    //   data-arg-from     取某个输入框的当前值作为参数
    //   data-event        监听的事件名，默认 click
    // =========================================================================
    const pageActions = {
        reload: () => location.reload()
    };

    function runPageAction(el) {
        const fn = pageActions[el.dataset.action] || window[el.dataset.action];
        if (typeof fn !== 'function') return;
        let arg;
        if (el.dataset.arg !== undefined) {
            arg = el.dataset.arg;
        } else if (el.dataset.argFrom) {
            const source = document.getElementById(el.dataset.argFrom);
            arg = source ? source.value : undefined;
        }
        fn(arg);
    }

    function findActionTarget(e, selector) {
        const target = e.target instanceof Element ? e.target : null;
        return target ? target.closest(selector) : null;
    }

    document.addEventListener('click', (e) => {
        const el = findActionTarget(e, '[data-action]:not([data-event])');
        if (!el) return;
        if (el.tagName === 'A') e.preventDefault();
        runPageAction(el);
    });

    document.addEventListener('change', (e) => {
        const el = findActionTarget(e, '[data-action][data-event="change"]');
        if (el) runPageAction(el);
    });
