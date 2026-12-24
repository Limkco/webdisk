document.addEventListener('DOMContentLoaded', () => {
    const byId = (id) => document.getElementById(id);
    const statusEl = byId('backupStatus');
    const historyEl = byId('backupHistory');
    const storageSelect = byId('backupStorageId');
    let dashboard = null;
    let selectedBackupStorageId = '';
    let editingBackupWebdavSource = false;
    const ADD_WEBDAV_OPTION = '__add_backup_webdav__';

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
        first.textContent = '-- 选择已启用的备份存储源 --';
        storageSelect.appendChild(first);
        const typeLabels = { s3: 'S3', webdav: 'WebDAV', telegram: 'Telegram', local: '本地文件系统' };
        (sources || []).forEach(source => {
            const option = document.createElement('option');
            option.value = source.id;
            option.textContent = `${source.name} (${typeLabels[source.type] || String(source.type).toUpperCase()})${source.backupOnly ? ' - 仅备份' : ''}${source.enabled ? '' : ' - 已停用'}`;
            option.disabled = !source.enabled;
            storageSelect.appendChild(option);
        });
        const addWebdav = document.createElement('option');
        addWebdav.value = ADD_WEBDAV_OPTION;
        addWebdav.textContent = '＋ 新增 WebDAV 备份源';
        storageSelect.appendChild(addWebdav);
        storageSelect.value = selectedId || '';
        selectedBackupStorageId = storageSelect.value;
    }

    function closeBackupWebdavManager() {
        const panel = byId('backupWebdavManagePanel');
        const toggle = byId('toggleBackupWebdavManageBtn');
        if (panel) panel.hidden = true;
        if (toggle) {
            toggle.setAttribute('aria-expanded', 'false');
            toggle.textContent = '管理专用 WebDAV';
        }
    }

    function renderBackupWebdavManagement(source) {
        const panel = byId('backupWebdavManagePanel');
        const toggle = byId('toggleBackupWebdavManageBtn');
        if (!panel || !toggle) return;
        toggle.hidden = !source;
        closeBackupWebdavManager();
        if (!source) return;

        byId('backupWebdavManagedName').textContent = source.name || '专用 WebDAV 备份';
        const endpoint = source.endpoint || '未设置';
        const username = source.hasUsername ? '已设置' : '未设置';
        const password = source.hasPassword ? '已保存' : '未设置';
        byId('backupWebdavManagedDetails').textContent = `地址：${endpoint} · 用户名：${username} · 密码：${password}`;
    }

    function renderHistory(backups) {
        if (!historyEl) return;
        historyEl.replaceChildren();
        if (!Array.isArray(backups) || backups.length === 0) {
            historyEl.textContent = '还没有在线备份。启用自动备份或点击“立即创建备份”创建一份。';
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
        renderBackupWebdavManagement(data.backupWebDAV);

        const keyStatus = byId('backupEncryptionStatus');
        const encryptionConfigured = data.encryptionConfigured === true;
        if (keyStatus) {
            if (encryptionConfigured) {
                keyStatus.textContent = '统一备份口令已配置。在线与离线备份共用此口令；输入新口令并保存可更换，留空则保持不变。';
                keyStatus.style.background = '#e8f5e9';
                keyStatus.style.color = '#246b37';
            } else {
                keyStatus.textContent = '尚未设置统一备份口令。请在上方输入一个非空口令并点击“保存自动备份设置”；长度不限。';
                keyStatus.style.background = '#fff8e1';
                keyStatus.style.color = '#7a5b00';
            }
        }
        ['runBackupNowBtn', 'downloadBackupBtn', 'restoreBackupFileBtn'].forEach(id => {
            const button = byId(id);
            if (button) button.disabled = !encryptionConfigured;
        });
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
            passphrase: byId('backupPassphrase').value,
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
            setStatus('备份设置与统一口令已保存。');
            byId('backupPassphrase').value = '';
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
        if (!dashboard?.encryptionConfigured) return setStatus('请先在上方设置并保存统一备份口令。', true);
        const button = byId('downloadBackupBtn');
        button.disabled = true;
        try {
            const response = await fetch('/api/admin/backups/export', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: '{}'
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
            setStatus('加密备份文件已下载；在线与离线备份共用已保存的统一口令。');
        } catch (error) { setStatus(`下载备份失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    async function confirmReplacement() {
        return window.confirm('此操作会用备份内容替换当前所有用户、权限、目录/文件索引、分享及系统配置；不会还原实际文件内容，并会注销所有登录会话。请确认继续。');
    }

    async function restoreOnlineBackup(backup) {
        if (!dashboard?.encryptionConfigured) return setStatus('在线备份密钥未配置，无法解密备份。', true);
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
        if (!file) return setStatus('请先选择备份文件。', true);
        if (!dashboard?.encryptionConfigured) return setStatus('请先在上方设置并保存该备份使用的口令。', true);
        if (!await confirmReplacement()) return;

        const button = byId('restoreBackupFileBtn');
        button.disabled = true;
        setStatus('正在解密并替换系统数据…');
        try {
            const form = new FormData();
            form.append('backupFile', file, file.name);
            form.append('replace', 'true');
            const data = await requestJson('/api/admin/backups/restore-file', { method: 'POST', body: form });
            setStatus(`${data.message || '恢复成功'}；页面即将转到登录页。`);
            byId('restoreBackupFile').value = '';
            setTimeout(() => { window.location.href = '/login'; }, 2500);
        } catch (error) { setStatus(`文件恢复失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    function closeBackupWebdavForm() {
        const form = byId('backupWebdavAddForm');
        if (form) form.style.display = 'none';
        editingBackupWebdavSource = false;
        byId('backupWebdavName').value = '';
        byId('backupWebdavEndpoint').value = '';
        byId('backupWebdavUsername').value = '';
        byId('backupWebdavPassword').value = '';
        byId('backupWebdavClearUsername').checked = false;
        byId('backupWebdavClearPassword').checked = false;
        byId('backupWebdavUsername').disabled = false;
        byId('backupWebdavPassword').disabled = false;
        byId('backupWebdavClearUsernameWrap').style.display = 'none';
        byId('backupWebdavClearPasswordWrap').style.display = 'none';
        byId('backupWebdavFormTitle').textContent = '新增 WebDAV 备份源';
        byId('saveBackupWebdavSourceBtn').textContent = '保存并选作备份源';
    }

    function openBackupWebdavForm(edit = false) {
        const form = byId('backupWebdavAddForm');
        if (!form) return;
        const source = dashboard?.backupWebDAV;
        if (edit && !source) return;

        editingBackupWebdavSource = edit;
        form.style.display = '';
        byId('backupWebdavFormTitle').textContent = edit ? '修改 WebDAV 备份源' : '新增 WebDAV 备份源';
        byId('saveBackupWebdavSourceBtn').textContent = edit ? '保存 WebDAV 配置' : '保存并选作备份源';
        byId('backupWebdavName').value = edit ? (source.name || '') : '';
        byId('backupWebdavEndpoint').value = edit ? (source.endpoint || '') : '';
        byId('backupWebdavUsername').value = '';
        byId('backupWebdavPassword').value = '';
        byId('backupWebdavClearUsername').checked = false;
        byId('backupWebdavClearPassword').checked = false;
        byId('backupWebdavUsername').disabled = false;
        byId('backupWebdavPassword').disabled = false;
        byId('backupWebdavClearUsernameWrap').style.display = edit ? 'flex' : 'none';
        byId('backupWebdavClearPasswordWrap').style.display = edit ? 'flex' : 'none';
        byId('backupWebdavEndpoint').focus();
    }

    storageSelect?.addEventListener('change', () => {
        if (storageSelect.value === ADD_WEBDAV_OPTION) {
            storageSelect.value = selectedBackupStorageId || '';
            closeBackupWebdavManager();
            openBackupWebdavForm(false);
            return;
        }

        selectedBackupStorageId = storageSelect.value;
        closeBackupWebdavManager();
        closeBackupWebdavForm();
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

    byId('cancelBackupWebdavSourceBtn')?.addEventListener('click', closeBackupWebdavForm);
    byId('toggleBackupWebdavManageBtn')?.addEventListener('click', () => {
        const panel = byId('backupWebdavManagePanel');
        const toggle = byId('toggleBackupWebdavManageBtn');
        const open = panel.hidden;
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open ? '收起 WebDAV 管理' : '管理专用 WebDAV';
    });
    byId('editBackupWebdavSourceBtn')?.addEventListener('click', () => openBackupWebdavForm(true));
    byId('backupWebdavClearUsername')?.addEventListener('change', event => {
        const username = byId('backupWebdavUsername');
        if (event.target.checked) username.value = '';
        username.disabled = event.target.checked;
    });
    byId('backupWebdavClearPassword')?.addEventListener('change', event => {
        const password = byId('backupWebdavPassword');
        if (event.target.checked) password.value = '';
        password.disabled = event.target.checked;
    });

    byId('deleteBackupWebdavSourceBtn')?.addEventListener('click', async () => {
        if (!dashboard?.backupWebDAV) return;
        const confirmed = window.confirm(
            '确定删除此专用 WebDAV 备份源吗？这只会移除保存的连接配置，不会删除 WebDAV 上已有的备份文件或历史记录。若它是当前备份目标，系统会清空该目标并禁用自动备份。'
        );
        if (!confirmed) return;

        const button = byId('deleteBackupWebdavSourceBtn');
        button.disabled = true;
        setStatus('正在删除专用 WebDAV 备份源…');
        try {
            const result = await requestJson('/api/admin/backups/webdav-source', { method: 'DELETE' });
            closeBackupWebdavForm();
            await refreshDashboard();
            if (!result.removed) {
                setStatus('专用 WebDAV 备份源已不存在；不会删除远端已有备份文件或历史记录。');
            } else if (result.automaticBackupDisabled) {
                setStatus('专用 WebDAV 备份源已删除；因它是当前目标，自动备份已禁用。远端已有备份文件和历史记录未删除。');
            } else if (result.backupTargetCleared) {
                setStatus('专用 WebDAV 备份源已删除；已清除备份目标。远端已有备份文件和历史记录未删除。');
            } else {
                setStatus('专用 WebDAV 备份源已删除；当前备份目标未受影响，远端已有备份文件和历史记录未删除。');
            }
        } catch (error) { setStatus(`删除 WebDAV 备份源失败：${error.message}`, true); }
        finally { button.disabled = false; }
    });

    byId('saveBackupWebdavSourceBtn')?.addEventListener('click', async () => {
        const endpoint = byId('backupWebdavEndpoint').value.trim();
        if (!endpoint) return setStatus('请填写 WebDAV 地址。', true);
        try {
            const parsed = new URL(endpoint);
            if (!['http:', 'https:'].includes(parsed.protocol)) return setStatus('WebDAV 地址必须使用 HTTP 或 HTTPS。', true);
        } catch (error) { return setStatus('请输入有效的 WebDAV 地址。', true); }

        const wasEditing = editingBackupWebdavSource;
        const body = {
            name: byId('backupWebdavName').value.trim(),
            endpoint,
            username: byId('backupWebdavUsername').value.trim(),
            password: byId('backupWebdavPassword').value
        };
        if (wasEditing && byId('backupWebdavClearUsername').checked) body.clearUsername = true;
        if (wasEditing && byId('backupWebdavClearPassword').checked) body.clearPassword = true;

        const button = byId('saveBackupWebdavSourceBtn');
        button.disabled = true;
        setStatus(wasEditing ? '正在保存专用 WebDAV 备份源配置…' : '正在保存专用 WebDAV 备份源…');
        try {
            const result = await requestJson('/api/admin/backups/webdav-source', {
                method: 'POST',
                body: JSON.stringify(body)
            });
            closeBackupWebdavForm();
            await refreshDashboard();
            if (wasEditing) {
                const isSelected = dashboard?.settings?.storageId === 'backup-only-webdav';
                setStatus(`WebDAV 备份源「${result.source.name}」配置已更新${isSelected ? '，当前备份目标保持不变' : '；当前备份目标未受影响'}。`);
            } else {
                setStatus(`WebDAV 备份源「${result.source.name}」已添加并选中；它不会挂载到文件列表。`);
            }
        } catch (error) {
            setStatus(`${wasEditing ? '更新' : '添加'} WebDAV 备份源失败：${error.message}`, true);
        } finally { button.disabled = false; }
    });

    refreshDashboard();
});
