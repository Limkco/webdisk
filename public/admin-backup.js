document.addEventListener('DOMContentLoaded', () => {
    const byId = (id) => document.getElementById(id);
    const statusEl = byId('backupStatus');
    const historyEl = byId('backupHistory');
    const storageSelect = byId('backupStorageId');
    let dashboard = null;

    function setStatus(message, error = false) {
        if (!statusEl) return;
        statusEl.textContent = message || '';
        statusEl.style.color = error ? '#b42318' : '#26713a';
    }

    async function requestJson(url, options = {}) {
        const response = await fetch(url, {
            credentials: 'same-origin',
            ...options,
            headers: {
                ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
                ...(options.headers || {})
            }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) throw new Error(data.message || `请求失败（HTTP ${response.status}）`);
        return data;
    }

    function formatTime(value) {
        if (!value) return '尚无备份';
        try { return new Date(value).toLocaleString(); } catch (e) { return String(value); }
    }

    function formatSize(value) {
        const bytes = Number(value) || 0;
        if (bytes < 1024) return `${bytes} B`;
        const units = ['KB', 'MB', 'GB'];
        let size = bytes / 1024;
        let index = 0;
        while (size >= 1024 && index < units.length - 1) { size /= 1024; index++; }
        return `${size.toFixed(2)} ${units[index]}`;
    }

    function populateStorageSources(sources, selectedId = '') {
        if (!storageSelect) return;
        storageSelect.replaceChildren();
        const first = document.createElement('option');
        first.value = '';
        first.textContent = '-- 选择已启用的 S3 / WebDAV / Telegram 源 --';
        storageSelect.appendChild(first);
        (sources || []).forEach(source => {
            const option = document.createElement('option');
            option.value = source.id;
            option.textContent = `${source.name} (${String(source.type).toUpperCase()})${source.enabled ? '' : ' - 已停用'}`;
            option.disabled = !source.enabled;
            storageSelect.appendChild(option);
        });
        storageSelect.value = selectedId || '';
    }

    function renderHistory(backups) {
        if (!historyEl) return;
        historyEl.replaceChildren();
        if (!Array.isArray(backups) || backups.length === 0) {
            historyEl.textContent = '还没有在线备份。启用自动备份或点击“立即备份到远端”创建一份。';
            return;
        }
        backups.forEach(backup => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;border-bottom:1px solid #eee;padding:9px 0;';
            const details = document.createElement('div');
            details.style.cssText = 'min-width:220px;flex:1;';
            const title = document.createElement('strong');
            title.textContent = `${formatTime(backup.createdAt)} · ${formatSize(backup.size)}`;
            const meta = document.createElement('div');
            meta.style.cssText = 'color:#777;font-size:.78rem;margin-top:3px;';
            meta.textContent = `${backup.storageType || ''} · ${backup.path || ''} · ${backup.fileName || ''} · ${backup.reason || ''}`;
            details.append(title, meta);
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'btn danger-btn';
            restore.textContent = '替换并恢复';
            restore.disabled = !dashboard?.encryptionConfigured;
            restore.addEventListener('click', () => restoreOnlineBackup(backup));
            row.append(details, restore);
            historyEl.appendChild(row);
        });
    }

    function renderDashboard(data) {
        dashboard = data;
        const settings = data.settings || {};
        byId('backupEnabled').checked = settings.enabled === true;
        byId('backupPath').value = settings.path || 'webdisk-backups';
        byId('backupFrequencyHours').value = settings.frequencyHours || 24;
        byId('backupRetentionCount').value = settings.retentionCount || 7;
        byId('backupOnChange').checked = settings.backupOnChange !== false;
        byId('backupDebounceMinutes').value = settings.changeDebounceMinutes || 15;
        populateStorageSources(data.storages, settings.storageId);

        const keyStatus = byId('backupEncryptionStatus');
        if (data.encryptionConfigured) {
            keyStatus.textContent = '在线自动备份加密密钥已配置。请保管好该密钥；更换密钥后，旧的在线备份需要原密钥才能解密。';
            keyStatus.style.background = '#e8f5e9';
            keyStatus.style.color = '#246b37';
        } else {
            keyStatus.textContent = '在线备份尚未配置加密密钥。请在 Cloudflare Pages Secrets 设置 BACKUP_ENCRYPTION_KEY（至少 12 个字符）并重新部署；例如：npx wrangler pages secret put BACKUP_ENCRYPTION_KEY --project-name cfilemanger。';
            keyStatus.style.background = '#fff8e1';
            keyStatus.style.color = '#7a5b00';
        }
        const state = data.state || {};
        const schedule = data.scheduleNote ? `${data.scheduleNote} ` : '';
        const last = state.lastBackupAt ? `最近备份：${formatTime(state.lastBackupAt)}。` : '尚无在线备份。';
        const reason = state.lastReason ? `触发方式：${state.lastReason}。` : '';
        setStatus(`${schedule}${last}${reason}${state.lastError || ''}`, !!state.lastError);
        renderHistory(data.backups);
    }

    async function refreshDashboard() {
        try {
            const data = await requestJson('/api/admin/backups');
            renderDashboard(data);
        } catch (error) {
            setStatus(`读取备份状态失败：${error.message}`, true);
            if (historyEl) historyEl.textContent = '读取在线备份历史失败。';
        }
    }

    function readSettingsForm() {
        return {
            enabled: byId('backupEnabled').checked,
            storageId: storageSelect.value,
            path: byId('backupPath').value.trim(),
            frequencyHours: Number(byId('backupFrequencyHours').value),
            retentionCount: Number(byId('backupRetentionCount').value),
            backupOnChange: byId('backupOnChange').checked,
            changeDebounceMinutes: Number(byId('backupDebounceMinutes').value)
        };
    }

    byId('saveBackupSettingsBtn')?.addEventListener('click', async () => {
        try {
            const data = await requestJson('/api/admin/backups/settings', {
                method: 'POST', body: JSON.stringify(readSettingsForm())
            });
            setStatus('自动备份设置已保存。');
            if (dashboard) dashboard.settings = data.settings;
            await refreshDashboard();
        } catch (error) { setStatus(`保存失败：${error.message}`, true); }
    });

    byId('runBackupNowBtn')?.addEventListener('click', async () => {
        const button = byId('runBackupNowBtn');
        button.disabled = true;
        setStatus('正在生成并上传加密备份…');
        try {
            const data = await requestJson('/api/admin/backups/run', { method: 'POST', body: '{}' });
            setStatus(`在线备份已完成：${data.backup.fileName}（${formatSize(data.backup.size)}）。`);
            await refreshDashboard();
        } catch (error) { setStatus(`在线备份失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    byId('downloadBackupBtn')?.addEventListener('click', async () => {
        const passwordInput = byId('backupPassphrase');
        const passphrase = passwordInput.value;
        if (passphrase.length < 12) return setStatus('离线备份口令至少需要 12 个字符。', true);
        const button = byId('downloadBackupBtn');
        button.disabled = true;
        try {
            const response = await fetch('/api/admin/backups/export', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ passphrase })
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.message || `导出失败（HTTP ${response.status}）`);
            }
            const blob = await response.blob();
            const disposition = response.headers.get('Content-Disposition') || '';
            const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || 'webdisk-backup.wdbak';
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setStatus('加密备份文件已下载。请记住口令；没有该口令无法恢复。');
            passwordInput.value = '';
        } catch (error) { setStatus(`下载备份失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    async function confirmReplacement() {
        return window.confirm('此操作会用备份内容替换当前所有用户、权限、目录/文件索引、分享及系统配置；不会还原实际文件内容，并会注销所有登录会话。请确认继续。');
    }

    async function restoreOnlineBackup(backup) {
        if (!dashboard?.encryptionConfigured) return setStatus('在线备份密钥未配置，无法解密远端备份。', true);
        if (!await confirmReplacement()) return;
        setStatus('正在下载、解密并替换系统数据…');
        try {
            const data = await requestJson('/api/admin/backups/restore-online', {
                method: 'POST', body: JSON.stringify({ backupId: backup.id, replace: true })
            });
            setStatus(`${data.message || '恢复成功'}；页面即将转到登录页。`);
            setTimeout(() => { window.location.href = '/login'; }, 2500);
        } catch (error) { setStatus(`在线恢复失败：${error.message}`, true); }
    }

    byId('restoreBackupFileBtn')?.addEventListener('click', async () => {
        const file = byId('restoreBackupFile').files?.[0];
        const passphrase = byId('restorePassphrase').value;
        if (!file) return setStatus('请先选择备份文件。', true);
        if (passphrase.length < 12) return setStatus('恢复口令至少需要 12 个字符。', true);
        if (!await confirmReplacement()) return;

        const button = byId('restoreBackupFileBtn');
        button.disabled = true;
        setStatus('正在解密并替换系统数据…');
        try {
            const form = new FormData();
            form.append('backupFile', file, file.name);
            form.append('passphrase', passphrase);
            form.append('replace', 'true');
            const data = await requestJson('/api/admin/backups/restore-file', { method: 'POST', body: form });
            setStatus(`${data.message || '恢复成功'}；页面即将转到登录页。`);
            byId('restorePassphrase').value = '';
            setTimeout(() => { window.location.href = '/login'; }, 2500);
        } catch (error) { setStatus(`文件恢复失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    storageSelect?.addEventListener('change', () => {
        const source = dashboard?.storages?.find(item => item.id === storageSelect.value);
        const help = byId('backupDestinationHelp');
        if (!source) {
            help.textContent = 'S3 与 WebDAV 会写入所选源的该目录；Telegram 不支持真实文件夹，会将该路径写入备份消息说明。';
        } else if (source.type === 'telegram') {
            help.textContent = 'Telegram 没有真实目录；备份会作为独立文档发到该源的 Chat，并在消息说明中标注此路径。为保证旧备份仍可恢复，Telegram 消息不会按保留份数自动删除。';
        } else {
            help.textContent = `${String(source.type).toUpperCase()} 备份会写入所选源下的该目录；不会写入网盘数据库索引。保留份数按此存储源和目录分别计算。`;
        }
    });

    refreshDashboard();
});
