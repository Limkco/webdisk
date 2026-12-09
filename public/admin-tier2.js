    // =========================================================================
    // 第二梯队：连接测试 / 存储对账 / 邀请码 / 用量统计 / 审计日志 / 强制下线
    // =========================================================================

    function esc(text) {
        return String(text ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
        }[ch]));
    }

    async function testStorage(mode) {
        if (!mode) return showMsg('请先选择一个存储后端', 'error');
        const payload = { mode };
        if (mode === 's3') {
            payload.s3 = {
                endpoint: document.getElementById('s3Endpoint').value.trim(),
                region: document.getElementById('s3Region').value.trim(),
                bucketName: document.getElementById('s3Bucket').value.trim(),
                accessKeyId: document.getElementById('s3AccessKey').value.trim(),
                secretAccessKey: document.getElementById('s3SecretKey').value.trim()
            };
        } else if (mode === 'webdav') {
            payload.webdav = {
                endpoint: document.getElementById('webdavEndpoint').value.trim(),
                username: document.getElementById('webdavUser').value.trim(),
                password: document.getElementById('webdavPass').value.trim()
            };
        } else if (mode === 'telegram') {
            payload.telegram = {
                botToken: document.getElementById('tgBotToken').value.trim(),
                chatId: document.getElementById('tgChatId').value.trim()
            };
        }

        showMsg('正在测试连接...', 'success');
        try {
            const res = await axios.post('/api/admin/storage-test', payload);
            showMsg(`${res.data.message}（${res.data.latencyMs} ms）`, 'success');
        } catch (e) {
            showMsg('连接失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function runReconcile() {
        const userId = document.getElementById('reconcileUserSelect').value;
        const deleteOrphans = document.getElementById('reconcileDeleteOrphans').checked;
        const box = document.getElementById('reconcileResult');
        box.innerHTML = '正在对账，请稍候...';
        try {
            const res = await axios.post('/api/admin/reconcile', { userId: userId || undefined, deleteOrphans });
            const r = res.data.report;
            box.innerHTML = `
                <p>后端：<strong>${esc(r.storageType)}</strong>，检查了 ${r.checked} 个文件${r.truncated ? '（已达单次上限，结果可能不完整）' : ''}。</p>
                <p style="color:${r.missing.length ? '#dc3545' : '#28a745'};">记录存在但对象缺失：${r.missing.length} 个</p>
                ${r.missing.slice(0, 20).map(m => `<div style="color:#dc3545;">· ${esc(m.fileName)}（${esc(m.error || '对象不存在')}）</div>`).join('')}
                <p style="color:${r.orphans.length ? '#856404' : '#28a745'};">孤儿对象：${r.orphans.length} 个${res.data.removedOrphans ? `（已删除 ${res.data.removedOrphans} 个）` : ''}</p>
                ${r.orphans.slice(0, 20).map(o => `<div style="color:#856404;">· ${esc(o.fileId)}（${formatSize(o.size)}）</div>`).join('')}
                ${r.orphanScan !== 'ok' ? `<p style="color:#856404;">孤儿扫描未完成：${esc(r.orphanScan)}</p>` : ''}`;
        } catch (e) {
            box.innerHTML = `<span style="color:#dc3545;">对账失败: ${esc(e.response?.data?.message || e.message)}</span>`;
        }
    }

    async function loadInvites() {
        const box = document.getElementById('inviteList');
        try {
            const res = await axios.get('/api/admin/invites');
            const invites = res.data.invites || [];
            if (invites.length === 0) {
                box.innerHTML = '<div style="padding:10px; color:#999; text-align:center;">暂无邀请码</div>';
                return;
            }
            box.innerHTML = '';
            invites.forEach(invite => {
                const row = document.createElement('div');
                row.className = 'user-list-item';

                const info = document.createElement('div');
                info.className = 'user-info';
                const code = document.createElement('code');
                code.style.fontSize = '1rem';
                code.textContent = invite.code;
                info.appendChild(code);

                const usage = document.createElement('span');
                usage.className = 'badge';
                usage.textContent = `已用 ${invite.usedCount} / ${invite.maxUses}`;
                info.appendChild(usage);

                const expiry = document.createElement('span');
                expiry.style.cssText = 'font-size:0.8rem;color:#999;';
                expiry.textContent = invite.expired
                    ? '已过期'
                    : (invite.expiresAt ? '有效期至 ' + new Date(invite.expiresAt).toLocaleString() : '永久有效');
                info.appendChild(expiry);

                const actions = document.createElement('div');
                const copyBtn = document.createElement('button');
                copyBtn.className = 'btn';
                copyBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;margin-right:5px;';
                copyBtn.innerHTML = '<i class="fas fa-copy"></i> 复制';
                copyBtn.addEventListener('click', async () => {
                    try {
                        await navigator.clipboard.writeText(invite.code);
                        copyBtn.innerHTML = '<i class="fas fa-check"></i> 已复制';
                        setTimeout(() => { copyBtn.innerHTML = '<i class="fas fa-copy"></i> 复制'; }, 1500);
                    } catch (e) {
                        alert('复制失败，请手动复制');
                    }
                });
                actions.appendChild(copyBtn);

                const revokeBtn = document.createElement('button');
                revokeBtn.className = 'btn danger-btn';
                revokeBtn.style.cssText = 'padding:2px 8px;font-size:0.8rem;';
                revokeBtn.innerHTML = '<i class="fas fa-times"></i> 作废';
                revokeBtn.addEventListener('click', async () => {
                    if (!confirm(`确定作废邀请码 ${invite.code}？`)) return;
                    try {
                        await axios.delete('/api/admin/invites/' + encodeURIComponent(invite.code));
                        loadInvites();
                    } catch (e) {
                        showMsg('作废失败: ' + (e.response?.data?.message || e.message), 'error');
                    }
                });
                actions.appendChild(revokeBtn);

                row.appendChild(info);
                row.appendChild(actions);
                box.appendChild(row);
            });
        } catch (e) {
            box.innerHTML = '<div style="padding:10px; color:#dc3545;">加载邀请码失败</div>';
        }
    }

    // ---------------------------------------------------------------------
    // 记录类功能开关：审计日志 / 操作记录 / 用量统计，默认全部关闭。
    // 关闭时会清空对应的历史数据，因此每次切换都先二次确认。
    // ---------------------------------------------------------------------
    const RECORDING_LABELS = {
        auditLogEnabled: '审计日志',
        operationLogEnabled: '操作记录',
        metricsEnabled: '用量统计'
    };

    function setRecordingRow(flag, enabled, counts) {
        const box = document.getElementById('recording-' + flag);
        if (box) box.checked = !!enabled;
        const cell = document.getElementById('recordingState-' + flag);
        if (!cell) return;
        let text = enabled ? '<span style="color:#28a745;">已开启</span>' : '<span style="color:#999;">已关闭</span>';
        if (counts) {
            if (flag === 'metricsEnabled') text += `　现存 ${counts.metricsRows || 0} 行统计`;
            else text += `　现存 ${counts.auditLogs || 0} 条记录`;
        }
        cell.innerHTML = text;
    }

    async function loadRecordingSwitches() {
        try {
            const res = await axios.get('/api/admin/recording');
            for (const flag of Object.keys(RECORDING_LABELS)) {
                setRecordingRow(flag, res.data[flag], res.data.counts);
            }
        } catch (e) {
            for (const flag of Object.keys(RECORDING_LABELS)) {
                const cell = document.getElementById('recordingState-' + flag);
                if (cell) cell.textContent = '读取失败：' + (e.response?.data?.message || e.message);
            }
        }
    }

    // 事件委托只传一个参数（data-arg），勾选态从复选框自身读取
    async function toggleRecording(flag) {
        if (!RECORDING_LABELS[flag]) return;
        const box = document.getElementById('recording-' + flag);
        const target = !!box?.checked;
        const label = RECORDING_LABELS[flag];

        if (!target && !confirm(`关闭「${label}」后会立即清空已保存的历史数据，且无法恢复。确定关闭吗？`)) {
            if (box) box.checked = true;
            return;
        }

        try {
            const res = await axios.post('/api/admin/recording', { flag, enabled: target });
            setRecordingRow(flag, res.data[flag], null);
            // 共用的 audit_logs 表可能被另一个开关影响，重新读一遍状态与行数
            await loadRecordingSwitches();
            const purged = res.data.purgedRows || 0;
            showMsg(target
                ? `已开启「${label}」`
                : `已关闭「${label}」${purged ? `，清空了 ${purged} 行历史数据` : ''}`);
        } catch (e) {
            if (box) box.checked = !target;
            showMsg('保存失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    // ---------------------------------------------------------------------
    // 开放注册开关（默认关闭）。在管理面板里点一下即刻生效，不用改环境变量、不用重部署。
    // ---------------------------------------------------------------------
    async function loadRegistrationSwitch() {
        const box = document.getElementById('allowRegistration');
        const hint = document.getElementById('registrationHint');
        if (!box) return;
        try {
            const res = await axios.get('/api/admin/registration');
            const open = !!res.data.allowRegistration;
            box.checked = open;
            updateRegistrationHint(open, res.data);
        } catch (e) {
            if (hint) hint.textContent = '读取注册设置失败：' + (e.response?.data?.message || e.message);
        }
    }

    function updateRegistrationHint(open, extra = {}) {
        const hint = document.getElementById('registrationHint');
        if (!hint) return;
        let text = open
            ? '当前：开放 —— 任何人都可以注册账号。'
            : '当前：关闭（默认）—— 新用户必须凭邀请码注册。';
        if (!extra.explicit && extra.envDefault) {
            text += '（当前值来自环境变量 ALLOW_REGISTRATION，保存后会以面板设置为准）';
        }
        hint.textContent = text;
    }

    async function toggleRegistration(checked) {
        const box = document.getElementById('allowRegistration');
        const target = typeof checked === 'boolean' ? checked : !!box?.checked;
        if (target && !confirm('开放自由注册后，任何访问到本站的人都能注册账号。确定开放吗？')) {
            if (box) box.checked = false;
            return;
        }
        try {
            const res = await axios.post('/api/admin/registration', { allowRegistration: target });
            if (box) box.checked = !!res.data.allowRegistration;
            updateRegistrationHint(!!res.data.allowRegistration, { explicit: true });
            showMsg(target ? '已开放自由注册' : '已关闭自由注册');
        } catch (e) {
            if (box) box.checked = !target;
            showMsg('保存失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function createInvite() {
        const maxUses = parseInt(document.getElementById('inviteMaxUses').value, 10);
        const expiresInDays = parseInt(document.getElementById('inviteExpiresDays').value, 10);
        try {
            const res = await axios.post('/api/admin/invites', { maxUses, expiresInDays });
            showMsg('邀请码已生成: ' + res.data.invite.code);
            loadInvites();
        } catch (e) {
            showMsg('生成失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function loadMetrics() {
        const days = document.getElementById('metricsDays').value;
        const userId = document.getElementById('metricsUserSelect').value;
        const summary = document.getElementById('metricsSummary');
        const chart = document.getElementById('metricsChart');
        const usersBox = document.getElementById('metricsUsers');
        try {
            const res = await axios.get(`/api/admin/metrics?days=${encodeURIComponent(days)}${userId ? '&userId=' + encodeURIComponent(userId) : ''}`);
            const series = res.data.series || [];
            const totals = series.reduce((acc, day) => {
                acc.upload += day.upload || 0;
                acc.uploadBytes += day.uploadBytes || 0;
                acc.download += day.download || 0;
                acc.downloadBytes += day.downloadBytes || 0;
                acc.shareDownload += day.shareDownload || 0;
                return acc;
            }, { upload: 0, uploadBytes: 0, download: 0, downloadBytes: 0, shareDownload: 0 });

            summary.innerHTML = `上传 ${totals.upload} 次 / ${formatSize(totals.uploadBytes)}，下载 ${totals.download} 次 / ${formatSize(totals.downloadBytes)}，分享下载 ${totals.shareDownload} 次
                <span style="margin-left:12px;"><i style="display:inline-block;width:10px;height:10px;background:#007bff;border-radius:2px;"></i> 上传</span>
                <span style="margin-left:8px;"><i style="display:inline-block;width:10px;height:10px;background:#28a745;border-radius:2px;"></i> 下载</span>`;

            const maxBytes = Math.max(1, ...series.map(day => Math.max(day.uploadBytes || 0, day.downloadBytes || 0)));
            chart.innerHTML = series.map(day => {
                const up = Math.round(((day.uploadBytes || 0) / maxBytes) * 100);
                const down = Math.round(((day.downloadBytes || 0) / maxBytes) * 100);
                return `<div class="usage-col" title="${day.day}&#10;上传 ${formatSize(day.uploadBytes || 0)}（${day.upload || 0} 次）&#10;下载 ${formatSize(day.downloadBytes || 0)}（${day.download || 0} 次）">
                    <div style="display:flex; align-items:flex-end; gap:2px; height:100%;">
                        <div class="usage-bar up" style="height:${up}%"></div>
                        <div class="usage-bar down" style="height:${down}%"></div>
                    </div>
                </div>`;
            }).join('');

            const users = res.data.users || [];
            usersBox.innerHTML = `
                <table class="data-table">
                    <thead><tr><th>用户</th><th>角色</th><th>已用空间</th><th>配额</th><th>使用率</th></tr></thead>
                    <tbody>
                        ${users.map(u => `
                            <tr>
                                <td>${esc(u.username)}</td>
                                <td>${u.isAdmin ? '管理员' : '用户'}</td>
                                <td>${formatSize(u.usedBytes)}</td>
                                <td>${u.maxBytes == 0 ? '无限' : formatSize(u.maxBytes)}</td>
                                <td>${u.maxBytes > 0 ? Math.min(100, Math.round((u.usedBytes / u.maxBytes) * 100)) + '%' : '-'}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>`;
        } catch (e) {
            summary.innerHTML = '<span style="color:#dc3545;">加载统计失败: ' + esc(e.response?.data?.message || e.message) + '</span>';
            chart.innerHTML = '';
            usersBox.innerHTML = '';
        }
    }

    async function loadAudit() {
        const userId = document.getElementById('auditUserSelect').value;
        const tbody = document.querySelector('#auditTable tbody');
        try {
            const res = await axios.get(`/api/admin/audit?limit=200${userId ? '&userId=' + encodeURIComponent(userId) : ''}`);
            const logs = res.data.logs || [];
            if (logs.length === 0) {
                tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#999;">暂无记录</td></tr>';
                return;
            }
            tbody.innerHTML = logs.map(log => `
                <tr>
                    <td>${new Date(log.created_at).toLocaleString()}</td>
                    <td>${esc(log.username || '-')}</td>
                    <td>${esc(log.action)}</td>
                    <td>${esc(log.target || '-')}</td>
                    <td>${esc(log.detail || '-')}</td>
                    <td>${esc(log.ip || '-')}</td>
                </tr>`).join('');
        } catch (e) {
            tbody.innerHTML = `<tr><td colspan="6" style="color:#dc3545;">加载失败: ${esc(e.response?.data?.message || e.message)}</td></tr>`;
        }
    }

    async function revokeSessions(userId, username) {
        if (!confirm(`确定让用户 "${username}" 的全部设备强制下线？`)) return;
        try {
            await axios.post('/api/admin/revoke-sessions', { userId });
            showMsg(`用户 ${username} 已强制下线`);
        } catch (e) {
            showMsg('操作失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }
