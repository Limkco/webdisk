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
    // 多存储源：源列表 CRUD + 目录挂载
    // ---------------------------------------------------------------------
    let storageSources = [];

    function storageTypeLabel(type) {
        return ({ s3: 'S3', webdav: 'WebDAV', telegram: 'Telegram', r2: 'R2' })[type] || type;
    }

    async function loadStorageSources() {
        const tbody = document.getElementById('storageSourceList');
        await loadMountFolders();
        try {
            const res = await axios.get('/api/admin/storages');
            storageSources = res.data.storages || [];
            const defaultId = res.data.defaultStorageId;
            const select = document.getElementById('mountSourceId');
            if (select) {
                const previousSelection = select.value;
                const enabledSources = storageSources.filter(source => source.enabled !== false);
                select.innerHTML = enabledSources.length
                    ? '<option value="">-- 选择已启用的源 --</option>'
                    : '<option value="">-- 没有已启用的源 --</option>';
                select.innerHTML += enabledSources
                    .map(source => `<option value="${esc(source.id)}">${esc(source.name)}（${storageTypeLabel(source.type)}）</option>`)
                    .join('');
                select.disabled = enabledSources.length === 0;
                if (enabledSources.some(source => source.id === previousSelection)) {
                    select.value = previousSelection;
                }
            }
            if (!tbody) return;
            const addDetails = document.getElementById('addStorageDetails');
            if (storageSources.length === 0) {
                // 一个源都没有时，直接把添加表单展开，别让人在空表里找入口
                if (addDetails) addDetails.open = true;
                tbody.innerHTML = '<tr><td colspan="5" style="color:#999;">还没有存储源。点下面的「+ 添加存储源」，选一个类型（S3 / WebDAV / Telegram / R2）并填参数。</td></tr>';
                return;
            }
            const byId = new Map(storageSources.map(s => [s.id, s]));
            const orphans = (res.data.orphanUsage || [])
                .map(o => `<div style="color:#856404;">· ${esc(byId.get(o.id) ? byId.get(o.id).name : o.id)}（已删除的源）：${formatSize(o.bytes)} / ${o.files} 个文件</div>`)
                .join('');
            if (orphans) {
                tbody.dataset.orphans = '1';
                const hint = document.getElementById('storageOrphanHint');
                if (hint) hint.innerHTML = orphans;
            }
            tbody.innerHTML = storageSources.map(s => `
                <tr>
                    <td><b>${esc(s.name)}</b>${s.id === defaultId ? ' <span class="badge badge-current">默认</span>' : ''}
                        ${renderSourceMounts(s)}
                        ${s.legacy ? '<br><span style="font-size:0.75rem;color:#999;">由旧配置自动识别</span>' : ''}</td>
                    <td>${esc(storageTypeLabel(s.type))}</td>
                    <td style="font-size:0.85rem;">${s.enabled
                        ? '<span style="color:#28a745;">启用</span>'
                        : '<span style="color:#999;">停用</span>'}
                        ${s.hasSecret ? '' : '<br><span style="font-size:0.75rem;color:#dc3545;">缺少密钥</span>'}</td>
                    <td style="font-size:0.85rem; min-width:180px;">${renderSourceUsage(s)}</td>
                    <td class="storage-action-cell">
                        <div class="storage-actions">
                            ${s.id === defaultId || !s.enabled ? '' : `<button class="btn btn-sm" data-storage-default="${esc(s.id)}">设为默认</button>`}
                            <button class="btn btn-sm" data-storage-edit="${esc(s.id)}">编辑</button>
                            <button class="btn btn-sm" data-storage-test="${esc(s.id)}">测试</button>
                            <button class="btn btn-sm" data-storage-toggle="${esc(s.id)}" data-enabled="${s.enabled ? '0' : '1'}">${s.enabled ? '停用' : '启用'}</button>
                            <button class="btn btn-sm danger-btn" data-storage-delete="${esc(s.id)}">删除</button>
                        </div>
                    </td>
                </tr>`).join('');
        } catch (e) {
            const select = document.getElementById('mountSourceId');
            if (select) {
                select.innerHTML = '<option value="">-- 加载存储源失败 --</option>';
                select.disabled = true;
            }
            if (tbody) tbody.innerHTML = `<tr><td colspan="5" style="color:#dc3545;">加载失败：${esc(e.response?.data?.message || e.message)}</td></tr>`;
        }
    }

    async function loadMountFolders() {
        const select = document.getElementById('mountFolderId');
        if (!select) return;
        const previousSelection = select.value;
        select.disabled = true;
        select.innerHTML = '<option value="">-- 正在加载目录 --</option>';
        try {
            const res = await axios.get('/api/admin/mount-folders');
            const folders = res.data.folders || [];
            select.innerHTML = folders.length
                ? '<option value="">-- 选择文件夹 --</option>'
                : '<option value="">-- 没有可挂载或可解除的目录 --</option>';
            select.innerHTML += folders.map(folder => {
                const status = folder.mounted ? '已挂载，可解除' : '空目录，可挂载';
                return `<option value="${esc(folder.id)}" data-mountable="${folder.mountable ? '1' : '0'}" data-mounted="${folder.mounted ? '1' : '0'}">${esc(folder.path)}（${status}）</option>`;
            }).join('');
            select.disabled = folders.length === 0;
            if (folders.some(folder => String(folder.id) === previousSelection)) {
                select.value = previousSelection;
            }
        } catch (e) {
            select.innerHTML = '<option value="">-- 加载目录列表失败 --</option>';
            select.disabled = true;
        }
    }

    // 只显示配置的挂载根；自动生成的用户别名不会计入挂载点数量。
    function renderSourceMounts(s) {
        const mounts = s.mounts || [];
        if (mounts.length === 0) {
            return '<br><span style="font-size:0.75rem;color:#999;">未挂载目录（只作默认源用）</span>';
        }
        const duplicateWarning = mounts.length > 1
            ? `<br><span style="font-size:0.75rem;color:#b45309;">检测到旧数据中有 ${mounts.length} 个配置挂载根（不含用户别名）；请管理员逐个解除多余挂载，系统不会自动删除。</span>`
            : '';
        return duplicateWarning + mounts.map(m => {
            const owner = m.ownerName ? ` · 所属管理员：${esc(m.ownerName)}` : '';
            const renameControl = m.ownedByCurrentUser
                ? `<button type="button" class="btn btn-sm" data-mount-rename="${esc(m.id)}" data-mount-name="${esc(m.name)}"
                    style="padding:1px 5px;font-size:0.7rem;margin-left:4px;">改名</button>`
                : '';
            const unmountControl = `<button type="button" class="btn btn-sm" data-mount-unmount="${esc(m.id)}" data-mount-name="${esc(m.name)}"
                style="padding:1px 5px;font-size:0.7rem;margin-left:3px;">解除</button>`;
            const controls = renameControl + unmountControl;
            return `<br><span style="font-size:0.75rem;color:#0a7;">
                <i class="fas fa-folder"></i> ${esc(m.name)}
                <span style="color:#999;">→ ${esc(m.path)}</span>${owner}
                ${controls}
            </span>`;
        }).join('');
    }

    function sourceContentCounts(source) {
        const value = source?.contents || {};
        return {
            files: Math.max(0, Number(value.files) || 0),
            folders: Math.max(0, Number(value.folders) || 0),
            mounts: Math.max(0, Number(value.mounts) || 0, Number(source?.mounts?.length) || 0),
            versions: Math.max(0, Number(value.versions) || 0)
        };
    }

    function hasSourceContent(counts) {
        return counts.files > 0 || counts.folders > 0 || counts.mounts > 0 || counts.versions > 0;
    }

    function sourceContentSummary(counts) {
        return `${counts.files} 个文件、${counts.folders} 个目录、${counts.mounts} 个配置挂载点和 ${counts.versions} 个私有版本`;
    }

    // 每个源的「记录占用」与操作影响：记录占用只统计当前文件，不含历史版本和回收站。
    function renderSourceUsage(s) {
        const usage = s.usage || { bytes: 0, files: 0, percent: null };
        const counts = sourceContentCounts(s);
        const impact = `<div style="font-size:0.72rem;color:#666;">索引检查：${counts.files} 个文件 · ${counts.folders} 个目录 · ${counts.mounts} 个挂载点</div>`;
        const used = formatSize(usage.bytes || 0);
        if (!s.quotaBytes) {
            return `<div>${used}</div>
                <div style="font-size:0.75rem;color:#999;">${usage.files || 0} 个文件 · 不限容量</div>${impact}`;
        }
        const percent = usage.percent == null ? 0 : usage.percent;
        const shown = Math.min(100, Math.max(0, percent));
        const color = percent > 95 ? '#dc3545' : (percent > 80 ? '#ffc107' : '#28a745');
        return `<div>${used} / ${formatSize(s.quotaBytes)}</div>
            <div style="height:7px;background:#eee;border-radius:4px;overflow:hidden;margin:3px 0;">
                <div style="height:100%;width:${shown.toFixed(1)}%;background:${color};"></div>
            </div>
            <div style="font-size:0.75rem;color:${percent > 95 ? '#dc3545' : '#999'};">
                ${percent.toFixed(1)}% · ${usage.files || 0} 个文件</div>${impact}`;
    }

    function onNewStorageTypeChange() {
        const type = document.getElementById('newStorageType')?.value;
        const show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
        show('newStorageWebdavFields', type === 'webdav');
        show('newStorageS3Fields', type === 's3');
        show('newStorageTelegramFields', type === 'telegram');
        show('newStorageR2Hint', type === 'r2');
    }

    function collectNewStorageConfig(type) {
        const val = (id) => document.getElementById(id)?.value?.trim() || '';
        if (type === 'webdav') {
            return { endpoint: val('newStorageWebdavEndpoint'), username: val('newStorageWebdavUser'), password: document.getElementById('newStorageWebdavPass')?.value || '' };
        }
        if (type === 's3') {
            return {
                endpoint: val('newStorageS3Endpoint'),
                bucketName: val('newStorageS3Bucket'),
                region: val('newStorageS3Region'),
                accessKeyId: val('newStorageS3Key'),
                secretAccessKey: document.getElementById('newStorageS3Secret')?.value || ''
            };
        }
        if (type === 'telegram') {
            return { botToken: document.getElementById('newStorageTgToken')?.value || '', chatId: val('newStorageTgChat') };
        }
        return {};
    }

    // ---------------------------------------------------------------------
    // 添加 / 编辑共用一个表单。editingStorageId 为空 = 新增，否则是编辑该源。
    // ---------------------------------------------------------------------
    const STORAGE_QUOTA_GB_BYTES = 1024 ** 3;
    let editingStorageId = '';
    let editingStorageMount = null;

    function formatQuotaInputGb(quotaBytes) {
        const bytes = Number(quotaBytes);
        if (!Number.isFinite(bytes) || bytes <= 0) return '';
        // 保留到 0.1 B 级别，编辑旧的非整 GB 配额时不会发生明显精度损失。
        return (bytes / STORAGE_QUOTA_GB_BYTES).toFixed(10).replace(/\.?0+$/, '');
    }

    function setStorageField(id, value) {
        const el = document.getElementById(id);
        if (el) el.value = value ?? '';
    }

    function fillNewStorageForm(source) {
        // 类型 + 参数
        setStorageField('newStorageType', source ? source.type : 'webdav');
        setStorageField('newStorageName', source ? source.name : '');
        setStorageField('newStorageQuota', source ? formatQuotaInputGb(source.quotaBytes) : '');
        // 单个挂载入口可随源配置一起改名；多个入口则通过列表中的独立按钮逐个修改。
        const mounts = Array.isArray(source?.mounts) ? source.mounts : [];
        editingStorageMount = source && mounts.length === 1 && mounts[0].ownedByCurrentUser
            ? { id: mounts[0].id, name: mounts[0].name }
            : null;
        setStorageField('newStorageMountName', editingStorageMount?.name || '');
        setStorageField('newStorageMountPath', '/');
        const mountNameEl = document.getElementById('newStorageMountName');
        if (mountNameEl) {
            mountNameEl.disabled = !!source && !editingStorageMount;
            mountNameEl.placeholder = source
                ? editingStorageMount ? '修改后点击「保存修改」同步更新目录名称' : '请在存储源列表中选择要改名的目录'
                : '例如：家里 NAS（留空则不建目录）';
        }
        const mountPathEl = document.getElementById('newStorageMountPath');
        if (mountPathEl) {
            mountPathEl.disabled = !!source;
            mountPathEl.placeholder = source ? '仅新增时填写远端路径' : '/';
        }
        const mountHelp = document.getElementById('newStorageMountHelp');
        if (mountHelp) {
            mountHelp.textContent = !source
                ? '填写「挂载目录名称」会在你的根目录下创建同名文件夹并挂载到此源；之后可直接往该文件夹上传。留空则此源只作为默认源，不创建目录。'
                : editingStorageMount
                    ? '修改后保存存储源时，会同步重命名此挂载入口及其他用户的别名；远端路径和文件不会改变。'
                    : mounts.length > 1
                        ? '检测到此源存在多个配置挂载根（自动生成的用户别名不计入）；这是旧数据重复挂载。请使用存储源列表中的「解除」按钮逐个处理，系统不会静默删除。'
                        : mounts.length === 1
                            ? `此挂载根属于「${mounts[0].ownerName || '其他管理员'}」；改名仅由所属管理员执行，管理员均可解除。`
                            : '此源当前没有挂载入口。编辑配置不会自动创建目录；要新增挂载，请使用下方目录挂载功能。';
        }
        const cfg = (source && source.config) || {};
        setStorageField('newStorageWebdavEndpoint', cfg.endpoint);
        setStorageField('newStorageWebdavUser', cfg.username);
        setStorageField('newStorageWebdavPass', '');
        setStorageField('newStorageS3Endpoint', cfg.endpoint);
        setStorageField('newStorageS3Bucket', cfg.bucketName);
        setStorageField('newStorageS3Region', cfg.region);
        setStorageField('newStorageS3Key', cfg.accessKeyId);
        setStorageField('newStorageS3Secret', '');
        setStorageField('newStorageTgToken', '');
        setStorageField('newStorageTgChat', cfg.chatId);

        // 密码留空 = 保持原值，用 placeholder 说明
        const pass = document.getElementById('newStorageWebdavPass');
        if (pass) pass.placeholder = source && source.hasSecret ? '已保存，留空则保持不变' : '';
        const secret = document.getElementById('newStorageS3Secret');
        if (secret) secret.placeholder = source && source.hasSecret ? '已保存，留空则保持不变' : '';
        const token = document.getElementById('newStorageTgToken');
        if (token) token.placeholder = source && source.hasSecret ? '已保存，留空则保持不变' : '';

        onNewStorageTypeChange();
    }

    function resetNewStorageForm() {
        editingStorageId = '';
        fillNewStorageForm(null);
        const btn = document.getElementById('submitStorageSourceBtn');
        if (btn) btn.innerHTML = '<i class="fas fa-plus"></i> 添加存储源';
        const cancel = document.getElementById('cancelStorageEditBtn');
        if (cancel) cancel.style.display = 'none';
    }

    function editStorageSource(id) {
        const source = storageSources.find(s => s.id === id);
        if (!source) return;
        editingStorageId = id;
        fillNewStorageForm(source);
        const btn = document.getElementById('submitStorageSourceBtn');
        if (btn) btn.innerHTML = '<i class="fas fa-save"></i> 保存修改';
        const cancel = document.getElementById('cancelStorageEditBtn');
        if (cancel) cancel.style.display = '';
        const details = document.getElementById('addStorageDetails');
        if (details) details.open = true;
        const nameInput = document.getElementById('newStorageName');
        if (nameInput) nameInput.focus();
    }

    async function addStorageSource() {
        const type = document.getElementById('newStorageType')?.value;
        const name = document.getElementById('newStorageName')?.value?.trim();
        const quotaRaw = document.getElementById('newStorageQuota')?.value?.trim() || '';
        const quotaGb = quotaRaw ? Number(quotaRaw) : 0;
        const quotaBytes = Math.round(quotaGb * STORAGE_QUOTA_GB_BYTES);
        if (!Number.isFinite(quotaGb) || quotaGb < 0 || !Number.isSafeInteger(quotaBytes) || (quotaGb > 0 && quotaBytes < 1)) {
            showMsg('容量上限请填写有效的 GB 数字（例如 300 表示 300GB；留空或 0 表示不限）', 'error');
            return;
        }
        const mountName = document.getElementById('newStorageMountName')?.value?.trim() || '';
        const mountPath = document.getElementById('newStorageMountPath')?.value?.trim() || '/';
        const payload = { type, name, config: collectNewStorageConfig(type), quotaBytes };
        if (editingStorageId) payload.id = editingStorageId;
        // 编辑时对唯一挂载入口改名；多个入口由列表里的独立按钮逐个修改。
        if (editingStorageId && editingStorageMount) {
            if (!mountName) return showMsg('挂载目录名称不能为空', 'error');
            if (mountName !== editingStorageMount.name) {
                payload.mountFolderId = Number(editingStorageMount.id);
                payload.mountFolderName = mountName;
            }
        }
        // 新增时才建挂载目录。
        if (!editingStorageId && mountName) {
            payload.mountFolder = mountName;
            payload.mountPath = mountPath;
        }

        try {
            const res = await axios.post('/api/admin/storages', payload);
            const isEdit = !!editingStorageId;
            const madeMount = res.data && res.data.mountFolder;
            const renamedMount = res.data && res.data.renamedMount;
            showMsg(isEdit
                ? `已保存${name ? '「' + name + '」' : ''}${renamedMount ? `；挂载目录已改为「${renamedMount.name}」` : ''}`
                : madeMount
                    ? `已添加存储源${name ? '「' + name + '」' : ''}，并建好挂载目录「${madeMount.name}」`
                    : `已添加存储源${name ? '「' + name + '」' : ''}`);
            resetNewStorageForm();
            await loadStorageSources();
            const details = document.getElementById('addStorageDetails');
            if (details && !isEdit) details.open = false;
            return res.data;
        } catch (e) {
            showMsg((editingStorageId ? '保存失败: ' : '添加失败: ') + (e.response?.data?.message || e.message), 'error');
        }
    }

    // 测试表单里当前填的内容（还没保存也可以测）
    async function testNewStorageSource() {
        const type = document.getElementById('newStorageType')?.value;
        const config = collectNewStorageConfig(type);
        // 编辑时密钥留空表示「保持原值」，让后端用已保存的那个去测
        const payload = { type, config };
        if (editingStorageId) {
            payload.id = editingStorageId;
            payload.config = config;
        }
        showMsg('正在测试连接…');
        try {
            const res = await axios.post('/api/admin/storage-test', payload);
            showMsg(`${res.data.message}（${res.data.latencyMs} ms）`);
        } catch (e) {
            showMsg('连接失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    function cancelStorageEdit() {
        resetNewStorageForm();
        showMsg('已取消编辑');
    }

    async function testStorageSource(id) {
        showMsg('正在测试连接…');
        try {
            const res = await axios.post('/api/admin/storage-test', { id });
            showMsg(`${res.data.message}（${res.data.latencyMs} ms）`);
        } catch (e) {
            showMsg('连接失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    function forceStorageWarning(operation, counts, sourceName = '该存储源') {
        const summary = sourceContentSummary(counts);
        if (operation === 'disable') {
            return `${sourceName}当前关联 ${summary}。强制停用只会停用源配置；数据、文件记录与挂载设置全部保留，但停用期间无法访问，重新启用后可恢复。是否强制停用？`;
        }
        return `${sourceName}当前关联 ${summary}。强制删除会清理本地索引、相关分享和私有版本对象并解除挂载，但不会删除远端实时文件；之后可重新添加源并扫描导入。确定强制删除？`;
    }

    function needsForceConfirmation(error) {
        return error?.response?.status === 409 && error.response.data?.requiresForce === true;
    }

    async function toggleStorageSource(id, enabled) {
        const source = storageSources.find(item => item.id === id);
        const counts = sourceContentCounts(source);
        const hasData = hasSourceContent(counts);
        let force = !enabled && hasData;
        if (!enabled) {
            const prompt = hasData
                ? forceStorageWarning('disable', counts, `「${source?.name || id}」`)
                : `停用「${source?.name || id}」后，其挂载暂时无法访问；数据与挂载设置会保留，重新启用后可恢复。确定停用吗？`;
            if (!confirm(prompt)) return;
        }
        try {
            let res;
            try {
                res = await axios.post('/api/admin/storages/update', { id, enabled, ...(force ? { force: true } : {}) });
            } catch (e) {
                if (!enabled && !force && needsForceConfirmation(e)) {
                    const serverCounts = sourceContentCounts({ contents: e.response.data.contents });
                    if (!confirm(forceStorageWarning('disable', serverCounts, `「${source?.name || id}」`))) return;
                    force = true;
                    res = await axios.post('/api/admin/storages/update', { id, enabled, force: true });
                } else {
                    throw e;
                }
            }
            showMsg(enabled ? '已启用该存储源' : '已停用该存储源；数据与挂载保留，重新启用后可恢复');
            await loadStorageSources();
            return res;
        } catch (e) {
            showMsg(e.response?.data?.message || e.message, 'error');
        }
    }

    async function setDefaultStorageSource(id) {
        try {
            await axios.post('/api/admin/storages/update', { setDefault: id });
            showMsg('已设为默认存储源');
            await loadStorageSources();
        } catch (e) {
            showMsg(e.response?.data?.message || e.message, 'error');
        }
    }

    async function deleteStorageSource(id) {
        const source = storageSources.find(item => item.id === id);
        const counts = sourceContentCounts(source);
        let force = hasSourceContent(counts);
        const prompt = force
            ? forceStorageWarning('delete', counts, `「${source?.name || id}」`)
            : `删除「${source?.name || id}」的配置？这会解除挂载并清理本地索引、相关分享和私有版本对象，但不会删除远端实时文件；之后可重新添加源并扫描导入。`;
        if (!confirm(prompt)) return;
        const url = `/api/admin/storages/${encodeURIComponent(id)}`;
        try {
            let res;
            try {
                res = await axios.delete(force ? `${url}?force=true` : url);
            } catch (e) {
                if (!force && needsForceConfirmation(e)) {
                    const serverCounts = sourceContentCounts({ contents: e.response.data.contents });
                    if (!confirm(forceStorageWarning('delete', serverCounts, `「${source?.name || id}」`))) return;
                    force = true;
                    res = await axios.delete(`${url}?force=true`);
                } else {
                    throw e;
                }
            }
            const removed = res.data?.removedMounts || [];
            const unmounted = res.data?.unmountedMounts || [];
            const purged = res.data?.purged || {};
            showMsg(`已删除存储源；清理 ${purged.files || 0} 个文件索引和 ${purged.versions || 0} 个私有版本${removed.length ? `；移除挂载目录：${removed.join('、')}` : ''}${unmounted.length ? `；保留空目录：${unmounted.join('、')}` : ''}；远端实时文件保留`);
            await loadStorageSources();
        } catch (e) {
            showMsg(e.response?.data?.message || e.message, 'error');
        }
    }

    async function renameMountedFolder(folderId, currentName) {
        const requestedName = window.prompt('输入新的挂载目录名称', currentName || '');
        if (requestedName === null) return;
        const name = requestedName.trim();
        if (!name) return showMsg('挂载目录名称不能为空', 'error');
        try {
            await axios.post('/api/admin/mount/rename', { folderId: Number(folderId), name });
            showMsg(`已将挂载目录改名为「${name}」`);
            await loadStorageSources();
        } catch (e) {
            showMsg('改名失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function unmountSourceFolder(folderId, name) {
        if (!confirm(`解除「${name || '该挂载目录'}」会清理本地镜像、相关分享和私有版本对象，但保留远端实时文件。自动创建的目录会按原规则移除，手动目录会保留为空目录。确定继续？`)) return;
        try {
            await axios.post('/api/admin/mount', { folderId: Number(folderId), unmount: true });
            showMsg(`已解除挂载「${name || ''}」；远端实时文件保留`);
            await loadStorageSources();
        } catch (e) {
            showMsg('解除失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    // 点击源列表里的操作按钮（表格是动态渲染的，用委托）
    document.addEventListener('click', (e) => {
        const target = e.target instanceof Element
            ? e.target.closest('[data-storage-default],[data-storage-toggle],[data-storage-delete],[data-storage-edit],[data-storage-test],[data-mount-rename],[data-mount-unmount]')
            : null;
        if (!target) return;
        if (target.dataset.mountRename) return renameMountedFolder(target.dataset.mountRename, target.dataset.mountName);
        if (target.dataset.mountUnmount) return unmountSourceFolder(target.dataset.mountUnmount, target.dataset.mountName);
        if (target.dataset.storageDefault) return setDefaultStorageSource(target.dataset.storageDefault);
        if (target.dataset.storageEdit) return editStorageSource(target.dataset.storageEdit);
        if (target.dataset.storageTest) return testStorageSource(target.dataset.storageTest);
        if (target.dataset.storageToggle) return toggleStorageSource(target.dataset.storageToggle, target.dataset.enabled === '1');
        if (target.dataset.storageDelete) return deleteStorageSource(target.dataset.storageDelete);
    });

    async function browseStoragePath() {
        const out = document.getElementById('mountBrowseResult');
        const sourceId = document.getElementById('mountSourceId')?.value;
        const path = document.getElementById('mountPath')?.value?.trim() || '/';
        if (!sourceId) return showMsg('请先选择一个存储源', 'error');
        if (out) out.innerHTML = '读取中…';
        try {
            const res = await axios.get(`/api/admin/storages/${encodeURIComponent(sourceId)}/browse?path=${encodeURIComponent(path)}`);
            const folders = res.data.folders || [];
            const files = res.data.files || [];
            if (out) {
                out.innerHTML = `<div>路径 <code>${esc(res.data.path)}</code>：${folders.length} 个子目录，${files.length} 个文件</div>` +
                    (folders.length ? `<div style="margin-top:6px;">${folders.map(f => `<a href="#" data-mount-goto="${esc(f.name)}" style="margin-right:10px;">${esc(f.name)}/</a>`).join('')}</div>` : '');
            }
        } catch (e) {
            if (out) out.innerHTML = `<span style="color:#dc3545;">${esc(e.response?.data?.message || e.message)}</span>`;
        }
    }

    // 点浏览结果里的子目录，进入下一层
    document.addEventListener('click', (e) => {
        const link = e.target instanceof Element ? e.target.closest('[data-mount-goto]') : null;
        if (!link) return;
        e.preventDefault();
        const input = document.getElementById('mountPath');
        if (!input) return;
        const base = input.value.trim() || '/';
        input.value = (base.replace(/\/+$/, '') + '/' + link.dataset.mountGoto).replace(/^\/+/, '/');
        browseStoragePath();
    });

    async function mountFolder() {
        const folderSelect = document.getElementById('mountFolderId');
        const folderId = folderSelect?.value;
        const selectedFolder = folderSelect?.selectedOptions?.[0];
        const sourceId = document.getElementById('mountSourceId')?.value;
        const path = document.getElementById('mountPath')?.value?.trim() || '/';
        if (!folderId) return showMsg('请选择要挂载的空文件夹', 'error');
        if (selectedFolder?.dataset.mountable !== '1') return showMsg('该目录已挂载或不可挂载，请选择空目录', 'error');
        if (!sourceId) return showMsg('请选择已启用的存储源', 'error');
        try {
            const res = await axios.post('/api/admin/mount', { folderId: Number(folderId), sourceId, path });
            showMsg(`已挂载到 ${res.data.path}`);
            await loadMountFolders();
        } catch (e) {
            showMsg('挂载失败: ' + (e.response?.data?.message || e.message), 'error');
        }
    }

    async function unmountFolder() {
        const folderSelect = document.getElementById('mountFolderId');
        const folderId = folderSelect?.value;
        const selectedFolder = folderSelect?.selectedOptions?.[0];
        if (!folderId) return showMsg('请选择已挂载的文件夹', 'error');
        if (selectedFolder?.dataset.mounted !== '1') return showMsg('请选择已挂载的文件夹', 'error');
        try {
            await axios.post('/api/admin/mount', { folderId: Number(folderId), unmount: true });
            showMsg('已解除挂载');
            await loadMountFolders();
        } catch (e) {
            showMsg('解除失败: ' + (e.response?.data?.message || e.message), 'error');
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

    let adminMountBrowserMounts = [];

    async function loadAdminMountHides() {
        const select = document.getElementById('adminMountBrowserSelect');
        const status = document.getElementById('adminMountHideStatus');
        const list = document.getElementById('adminMountHideList');
        if (!select || !status || !list) return;
        const value = select.value;
        const [, rawMountFolderId] = String(value || '').split(':');
        const mountFolderId = Number.parseInt(rawMountFolderId, 10);
        if (!Number.isInteger(mountFolderId) || mountFolderId <= 0) {
            status.textContent = '请选择挂载目录以管理可见性。';
            list.replaceChildren();
            return;
        }
        status.textContent = '正在读取用户可见性…';
        list.textContent = '加载中…';
        try {
            const res = await axios.get(`/api/admin/mount-hides?mountFolderId=${encodeURIComponent(mountFolderId)}`);
            const users = res.data.users || [];
            list.replaceChildren();
            if (users.length === 0) {
                list.textContent = '没有其他用户；挂载所属用户始终可见。';
            }
            for (const user of users) {
                const row = document.createElement('div');
                row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:12px;padding:7px 0;border-bottom:1px solid #eee;';
                const label = document.createElement('span');
                label.textContent = `${user.username} · ${user.hidden ? '已隐藏' : '默认可见（完整读写）'}`;
                const toggle = document.createElement('button');
                toggle.type = 'button';
                toggle.className = user.hidden ? 'btn success-btn' : 'btn';
                toggle.textContent = user.hidden ? '重新开放' : '隐藏';
                toggle.addEventListener('click', async () => {
                    const hidden = !user.hidden;
                    if (hidden && !window.confirm(`对用户「${user.username}」隐藏此挂载目录？其将立即失去读写访问。`)) return;
                    toggle.disabled = true;
                    try {
                        await axios.post('/api/admin/mount-hides', { mountFolderId, userId: user.id, hidden });
                        await loadAdminMountHides();
                    } catch (e) {
                        status.textContent = e.response?.data?.message || e.message || '更新可见性失败';
                        toggle.disabled = false;
                    }
                });
                row.append(label, toggle);
                list.appendChild(row);
            }
            status.textContent = `挂载「${res.data.mount?.name || ''}」：默认开放给所有用户（所属用户除外，不可隐藏）。`;
        } catch (e) {
            list.textContent = '无法加载用户可见性。';
            status.textContent = e.response?.data?.message || e.message || '加载隐藏例外失败';
        }
    }

    document.getElementById('adminMountBrowserSelect')?.addEventListener('change', loadAdminMountHides);

    async function loadAdminMounts() {
        const select = document.getElementById('adminMountBrowserSelect');
        const status = document.getElementById('adminMountBrowserStatus');
        const contents = document.getElementById('adminMountBrowserContents');
        if (!select || !status || !contents) return;
        const previousSelection = select.value;
        status.textContent = '正在加载全站挂载目录...';
        try {
            const res = await axios.get('/api/admin/mount-browser');
            adminMountBrowserMounts = res.data.mounts || [];
            select.innerHTML = '';
            if (adminMountBrowserMounts.length === 0) {
                select.add(new Option('-- 没有挂载目录 --', ''));
                status.textContent = '当前没有可浏览的挂载目录。';
                contents.textContent = '没有挂载目录。';
                await loadAdminMountHides();
                return;
            }
            select.add(new Option('-- 选择挂载目录 --', ''));
            for (const mount of adminMountBrowserMounts) {
                const value = `${mount.userId}:${mount.folderId}`;
                const alias = mount.isSharedAlias ? ' · 共享别名' : '';
                const label = `${mount.ownerName} / ${mount.name} → ${mount.remotePath}（${mount.sourceName} · ${mount.sourceType}${alias}）`;
                select.add(new Option(label, value));
            }
            if (adminMountBrowserMounts.some(mount => `${mount.userId}:${mount.folderId}` === previousSelection)) {
                select.value = previousSelection;
            }
            status.textContent = `已加载 ${adminMountBrowserMounts.length} 个挂载目录。`;
            contents.textContent = '选择目录后点击“打开”查看文件与子目录。';
            await loadAdminMountHides();
        } catch (e) {
            select.innerHTML = '';
            select.add(new Option('-- 加载失败 --', ''));
            status.textContent = '加载挂载目录失败: ' + (e.response?.data?.message || e.message);
            contents.textContent = '无法加载挂载目录。';
        }
    }

    function openSelectedAdminMount() {
        const value = document.getElementById('adminMountBrowserSelect')?.value;
        if (!value) {
            showMsg('请先选择挂载目录', 'error');
            return;
        }
        openAdminMountFolder(value);
    }

    async function openAdminMountFolder(value) {
        const [userId, folderId] = String(value || '').split(':').map(part => Number.parseInt(part, 10));
        const status = document.getElementById('adminMountBrowserStatus');
        const breadcrumb = document.getElementById('adminMountBrowserPath');
        const contentsBox = document.getElementById('adminMountBrowserContents');
        if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(folderId) || folderId <= 0) return;
        status.textContent = '正在读取挂载目录...';
        breadcrumb.textContent = '';
        contentsBox.textContent = '加载中...';
        try {
            const res = await axios.get(`/api/admin/mount-browser/${userId}/${folderId}`);
            const body = res.data;
            const path = body.path || [];
            const rootId = String(body.mount?.rootFolderId ?? '');
            let insideMount = false;
            path.forEach(item => {
                if (String(item.id) === rootId) insideMount = true;
                if (!insideMount) return;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn';
                button.style.cssText = 'padding:2px 7px;margin-right:4px;color:#2563eb;background:#f1f5f9;';
                button.textContent = item.name;
                button.dataset.action = 'openAdminMountFolder';
                button.dataset.arg = `${userId}:${item.id}`;
                breadcrumb.appendChild(button);
                const separator = document.createElement('span');
                separator.textContent = ' / ';
                breadcrumb.appendChild(separator);
            });
            if (breadcrumb.lastChild?.textContent === ' / ') breadcrumb.lastChild.remove();

            const ownerLabel = document.createElement('span');
            ownerLabel.style.cssText = 'display:block;color:#666;font-size:0.8rem;margin-top:5px;';
            ownerLabel.textContent = `${body.owner?.username || ''} · ${body.mount?.sourceName || ''} (${body.mount?.sourceType || ''}) · ${body.mount?.remotePath || '/'}`;
            breadcrumb.appendChild(ownerLabel);

            const folders = body.contents?.folders || [];
            const files = body.contents?.files || [];
            if (folders.length === 0 && files.length === 0) {
                contentsBox.textContent = '此目录为空。';
            } else {
                const table = document.createElement('table');
                table.className = 'data-table';
                table.innerHTML = '<thead><tr><th>名称</th><th>类型</th><th>大小</th><th>修改时间</th></tr></thead>';
                const tbody = document.createElement('tbody');
                for (const folder of folders) {
                    const row = document.createElement('tr');
                    const name = document.createElement('td');
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'btn';
                    button.style.cssText = 'padding:2px 7px;color:#2563eb;background:#f1f5f9;';
                    button.textContent = `📁 ${folder.name}`;
                    button.dataset.action = 'openAdminMountFolder';
                    button.dataset.arg = `${userId}:${folder.id}`;
                    name.appendChild(button);
                    row.appendChild(name);
                    const type = document.createElement('td'); type.textContent = '文件夹'; row.appendChild(type);
                    const size = document.createElement('td'); size.textContent = '—'; row.appendChild(size);
                    const date = document.createElement('td'); date.textContent = '—'; row.appendChild(date);
                    tbody.appendChild(row);
                }
                for (const file of files) {
                    const row = document.createElement('tr');
                    const name = document.createElement('td'); name.textContent = `📄 ${file.name}`; row.appendChild(name);
                    const type = document.createElement('td'); type.textContent = file.mimetype || '文件'; row.appendChild(type);
                    const size = document.createElement('td'); size.textContent = formatSize(Number(file.size) || 0); row.appendChild(size);
                    const date = document.createElement('td'); date.textContent = file.date ? new Date(file.date).toLocaleString() : '—'; row.appendChild(date);
                    tbody.appendChild(row);
                }
                table.appendChild(tbody);
                contentsBox.replaceChildren(table);
            }
            status.textContent = `已加载 ${folders.length} 个子目录、${files.length} 个文件。`;
        } catch (e) {
            status.textContent = '读取挂载目录失败: ' + (e.response?.data?.message || e.message);
            contentsBox.textContent = '无法读取此目录。';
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
