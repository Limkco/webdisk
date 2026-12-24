    document.addEventListener('DOMContentLoaded', () => {
        loadSettings();
    });

    // 存储当前用户列表数据，用于切换选择时自动填充配额
    let cachedUsers = [];
    let currentUserId = null;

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

    function showMsg(text, type = 'success') {
        const el = document.getElementById('statusMsg');
        el.textContent = text;
        el.className = `status-msg ${type === 'success' ? 'msg-success' : 'msg-error'}`;
        el.style.display = 'block';
        setTimeout(() => el.style.display = 'none', 3000);
    }

    async function loadSettings() {
        try {
            const me = (await axios.get('/api/user/me')).data || {};
            if (!me.isAdmin) {
                if (me.permissions?.storageManage !== true) {
                    document.querySelectorAll('.section').forEach(section => { section.hidden = true; });
                    const title = document.querySelector('.admin-container h2');
                    if (title) title.textContent = '权限不足';
                    showMsg('需要“存储源管理”权限才能打开此页面', 'error');
                    return;
                }

                document.body.dataset.storageManagerOnly = 'true';
                document.querySelectorAll('.section:not(#multiStorageSection)').forEach(section => { section.hidden = true; });
                const title = document.querySelector('.admin-container h2');
                if (title) title.innerHTML = '<i class="fas fa-server"></i> 存储源管理';
                if (typeof loadStorageSources === 'function') await loadStorageSources();
                return;
            }

            // 存储源列表（唯一的存储配置入口，见 admin-tier2.js）
            if (typeof loadStorageSources === 'function') await loadStorageSources();

            // 加载用户列表
            await loadUsers();

            // 第二梯队功能
            if (typeof loadRecordingSwitches === 'function') loadRecordingSwitches();
            if (typeof loadRegistrationSwitch === 'function') loadRegistrationSwitch();
            loadInvites();
            loadMetrics();
            loadAudit();
            if (typeof loadFileSaveOperations === 'function') loadFileSaveOperations();

        } catch (e) {
            console.error(e);
            showMsg('加载部分配置失败，请检查控制台', 'error');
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
            const allUsers = res.data.users || [];
            const parsedCurrentUserId = Number(res.data.currentUserId);
            currentUserId = Number.isFinite(parsedCurrentUserId) ? parsedCurrentUserId : null;
            const currentUserIsDefaultAdmin = allUsers.some(user =>
                Number(user.id) === currentUserId && String(user.username || '').toLowerCase() === 'admin'
            );
            const users = currentUserIsDefaultAdmin
                ? allUsers
                : allUsers.filter(user => String(user.username || '').toLowerCase() !== 'admin');
            cachedUsers = users; // 缓存当前管理员可管理的用户列表供配额换算使用
            
            listEl.innerHTML = '';
            quotaSel.innerHTML = '<option value="">-- 选择用户 --</option>';
            scanSel.innerHTML = '';

            users.forEach(u => {
                const isDefaultAdmin = String(u.username || '').toLowerCase() === 'admin';
                const isCurrentUser = currentUserId !== null && Number(u.id) === currentUserId;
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
                if (u.is_disabled) {
                    const disabledBadge = document.createElement('span');
                    disabledBadge.className = 'badge';
                    disabledBadge.style.cssText = 'background:#fee2e2;color:#991b1b;';
                    disabledBadge.textContent = '已停用';
                    info.appendChild(disabledBadge);
                }
                if (isDefaultAdmin) {
                    const defaultBadge = document.createElement('span');
                    defaultBadge.className = 'badge';
                    defaultBadge.textContent = '默认管理员（不可删除）';
                    defaultBadge.title = '非默认管理员不能修改该账号密码';
                    info.appendChild(defaultBadge);
                }

                const usage = document.createElement('span');
                usage.style.fontSize = '0.8rem';
                usage.style.color = '#999';
                usage.textContent = `已用: ${formatSize(u.used_storage_bytes)} / 配额: ${u.max_storage_bytes == 0 ? '无限' : formatSize(u.max_storage_bytes)}`;
                info.appendChild(usage);
                div.appendChild(info);

                const actions = document.createElement('div');
                actions.className = 'user-actions';

                if (!isDefaultAdmin || isCurrentUser) {
                    const pwBtn = document.createElement('button');
                    pwBtn.className = 'btn warning-btn';
                    pwBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;';
                    pwBtn.innerHTML = '<i class="fas fa-key"></i> 修改密码';
                    pwBtn.addEventListener('click', () => changePassword(u.id, u.username));
                    actions.appendChild(pwBtn);
                }

                const kickBtn = document.createElement('button');
                kickBtn.className = 'btn';
                kickBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;background:#6c757d;color:#fff;';
                kickBtn.innerHTML = '<i class="fas fa-sign-out-alt"></i> 强制下线';
                kickBtn.addEventListener('click', () => revokeSessions(u.id, u.username));
                actions.appendChild(kickBtn);

                if (!u.is_admin) {
                    const permissionBtn = document.createElement('button');
                    permissionBtn.className = 'btn';
                    permissionBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;background:#0f766e;color:#fff;';
                    permissionBtn.innerHTML = '<i class="fas fa-user-cog"></i> 权限';
                    permissionBtn.addEventListener('click', () => openUserPermissions(u));
                    actions.appendChild(permissionBtn);
                }

                if (!u.is_admin) {
                    const promoteBtn = document.createElement('button');
                    promoteBtn.className = 'btn primary-btn';
                    promoteBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;';
                    promoteBtn.innerHTML = '<i class="fas fa-user-shield"></i> 设为管理员';
                    promoteBtn.addEventListener('click', () => promoteUser(u.id, u.username));
                    actions.appendChild(promoteBtn);
                }

                if (!isDefaultAdmin && !isCurrentUser) {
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

    function openUserPermissions(user) {
        const modal = document.getElementById('userPermissionModal');
        if (!modal || !user || user.is_admin) return;
        modal.dataset.userId = String(user.id);
        document.getElementById('userPermissionTitle').textContent = `用户权限 · ${user.username}`;
        const permissions = user.permissions && typeof user.permissions === 'object' ? user.permissions : {};
        modal.querySelectorAll('[data-user-permission]').forEach(input => {
            const key = input.dataset.userPermission;
            input.checked = Object.prototype.hasOwnProperty.call(permissions, key) ? permissions[key] === true : true;
        });
        document.getElementById('userPermissionDisabled').checked = !!user.is_disabled;
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
    }

    function closeUserPermissions() {
        const modal = document.getElementById('userPermissionModal');
        if (!modal) return;
        modal.classList.remove('open');
        modal.setAttribute('aria-hidden', 'true');
        delete modal.dataset.userId;
    }

    async function saveUserPermissions() {
        const modal = document.getElementById('userPermissionModal');
        const userId = modal?.dataset.userId;
        if (!userId) return;
        const permissions = {};
        modal.querySelectorAll('[data-user-permission]').forEach(input => {
            permissions[input.dataset.userPermission] = !!input.checked;
        });
        const button = document.getElementById('saveUserPermissionsBtn');
        if (button) button.disabled = true;
        try {
            await axios.post('/api/admin/user-permissions', {
                userId,
                permissions,
                isDisabled: document.getElementById('userPermissionDisabled').checked
            });
            showMsg('用户权限已更新');
            closeUserPermissions();
            await loadUsers();
        } catch (e) {
            showMsg('保存权限失败: ' + (e.response?.data?.message || e.message), 'error');
        } finally {
            if (button) button.disabled = false;
        }
    }

    document.addEventListener('click', (e) => {
        const modal = document.getElementById('userPermissionModal');
        if (modal && e.target === modal) closeUserPermissions();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeUserPermissions();
    });

    async function addUser() {
        const u = document.getElementById('newUsername').value;
        const p = document.getElementById('newPassword').value;
        if (!u) return showMsg('请输入用户名', 'error');
        try {
            await axios.post('/api/admin/add-user', { username: u, password: p });
            showMsg('用户添加成功');
            loadUsers();
            document.getElementById('newUsername').value = '';
            document.getElementById('newPassword').value = '';
        } catch (e) { showMsg('添加失败: ' + (e.response?.data?.message || e.message), 'error'); }
    }

    async function promoteUser(id, username) {
        if (!confirm(`确定将用户“${username}”提升为管理员？管理员密码必须至少 6 位；如果当前密码不足，请先修改密码。管理员可以访问系统管理与全站挂载目录。`)) return;
        try {
            await axios.post('/api/admin/promote-user', { userId: id });
            showMsg(`用户 ${username} 已设为管理员`);
            await loadUsers();
        } catch (e) {
            showMsg('设置失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function changePassword(id, username) {
        const newPass = prompt(`请输入用户 "${username}" 的新密码（普通用户可留空；管理员至少 6 位）:`);
        if (newPass === null) return; // Cancelled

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
        const storageId = document.getElementById('scanStorageSelect')?.value;
        if (!uid) return;
        if (!storageId) return showMsg('请选择一个启用的存储源', 'error');
        const logEl = document.getElementById('scanLog');
        logEl.style.display = 'block';
        logEl.textContent = '正在发起扫描...\n';
        
        try {
            const response = await fetch('/api/admin/scan', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ userId: uid, storageId })
            });
            if (!response.ok) {
                const errorText = await response.text();
                let message = errorText;
                try { message = JSON.parse(errorText).message || errorText; } catch (e) {}
                logEl.textContent += `\n扫描启动失败: ${message}`;
                return;
            }
            if (!response.body) throw new Error('服务器未返回扫描日志流');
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
