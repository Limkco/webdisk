// public/manager.js - 修复移动无响应及合并递归问题

// =================================================================================
// 1. 全局工具函数 (无依赖，放在最外层)
// =================================================================================

function getIconClass(item) {
    if (item.type === 'folder') return 'fas fa-folder';
    const name = item.name || ''; 
    const ext = name.split('.').pop().toLowerCase();
    
    if (['jpg','jpeg','png','gif','bmp','webp'].includes(ext)) return 'fas fa-file-image';
    if (['mp4','mov','avi','mkv','webm'].includes(ext)) return 'fas fa-file-video';
    if (['mp3','wav','ogg','flac'].includes(ext)) return 'fas fa-file-audio';
    if (['pdf'].includes(ext)) return 'fas fa-file-pdf';
    if (['zip','rar','7z','tar','gz'].includes(ext)) return 'fas fa-file-archive';
    if (['txt','md','js','html','css','json','py','java','c','cpp','h','xml','log','ini','conf'].includes(ext)) return 'fas fa-file-alt';
    return 'fas fa-file';
}

function getItemId(item) { 
    return item.type === 'file' ? `file:${item.message_id}` : `folder:${item.id}`; 
}

function parseItemId(str) { 
    if (!str) return [null, null];
    const p = str.split(':'); 
    return [p[0], p[1]]; 
}

function escapeHtml(text) { 
    if (!text) return ''; 
    return text.replace(/[&<>"']/g, m => ({ 
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' 
    })[m]); 
}

function formatSize(bytes) { 
    if (bytes === 0 || bytes === undefined) return '0 B'; 
    const k = 1024; 
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']; 
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]; 
}

// 获取显示名称，将 "/" 转换为 "根目录"
function getDisplayName(name) {
    // 根目录在数据库中的名称是 "/"；用户自己命名为 root 的文件夹应原样显示
    return name === '/' ? '根目录' : name;
}

// =================================================================================
// 2. 主程序逻辑
// =================================================================================
document.addEventListener('DOMContentLoaded', () => {
    
    // --- 变量声明 ---
    let currentFolderId = null; 
    let currentPath = [];       
    let items = [];             
    let selectedItems = new Set(); 
    let isMultiSelectMode = false; 
    let viewMode = localStorage.getItem('viewMode') || 'grid'; 
    let isTrashMode = false;
    
    // 排序状态：默认按名称升序
    let sortState = { field: 'name', direction: 'asc' };

    // 冲突解决状态
    let conflictResolutionState = { applyToAll: false, choice: null };
    
    let selectedMoveTargetId = null;
    
    // 临时存储当前正在尝试解锁的文件夹 ID
    let pendingUnlockFolderId = null; 

    // --- DOM 引用 ---
    const itemGrid = document.getElementById('itemGrid');
    const itemListView = document.getElementById('itemListView');
    const itemListBody = document.getElementById('itemListBody');
    const breadcrumb = document.getElementById('breadcrumb');
    const searchInput = document.getElementById('searchInput');
    const searchForm = document.getElementById('searchForm');
    
    const taskStatusBar = document.getElementById('taskStatusBar');
    const taskIcon = document.getElementById('taskIcon');
    const taskText = document.getElementById('taskText');
    const taskProgress = document.getElementById('taskProgress');

    const uploadModal = document.getElementById('uploadModal');
    const uploadForm = document.getElementById('uploadForm');
    const folderSelect = document.getElementById('folderSelect');
    const progressBar = document.getElementById('progressBar');
    const progressArea = document.getElementById('progressArea');
    const fileInput = document.getElementById('fileInput');
    const folderInput = document.getElementById('folderInput');
    
    let uploadStatusText = document.getElementById('uploadStatusText');
    if (!uploadStatusText && progressArea) {
        uploadStatusText = document.createElement('div');
        uploadStatusText.id = 'uploadStatusText';
        uploadStatusText.style.textAlign = 'center';
        uploadStatusText.style.fontSize = '12px';
        uploadStatusText.style.marginTop = '5px';
        progressArea.appendChild(uploadStatusText);
    }
    
    const quotaUsedEl = document.getElementById('quotaUsed');
    const quotaMaxEl = document.getElementById('quotaMax');
    const quotaBar = document.getElementById('quotaBar');
    
    const contextMenu = document.getElementById('contextMenu');
    const ctxCreateFolderBtn = document.getElementById('ctxCreateFolderBtn');
    const ctxCreateFileBtn = document.getElementById('ctxCreateFileBtn');
    
    const editBtn = document.getElementById('editBtn');
    const downloadBtn = document.getElementById('downloadBtn');
    const openBtn = document.getElementById('openBtn');
    const previewBtn = document.getElementById('previewBtn');
    const lockBtn = document.getElementById('lockBtn');
    const renameBtn = document.getElementById('renameBtn');
    const deleteBtn = document.getElementById('deleteBtn');

    const viewSwitchBtn = document.getElementById('view-switch-btn');
    const trashBtn = document.getElementById('trashBtn'); 
    const trashBanner = document.getElementById('trashBanner'); 
    const emptyTrashBtn = document.getElementById('emptyTrashBtn'); 
    const restoreBtn = document.getElementById('restoreBtn'); 
    const deleteForeverBtn = document.getElementById('deleteForeverBtn'); 
    const dropZoneOverlay = document.getElementById('dropZoneOverlay');

    const moveModal = document.getElementById('moveModal');
    const moveBtn = document.getElementById('moveBtn');
    const folderTree = document.getElementById('folderTree');
    const confirmMoveBtn = document.getElementById('confirmMoveBtn');
    const cancelMoveBtn = document.getElementById('cancelMoveBtn');

    const shareModal = document.getElementById('shareModal');
    const shareBtn = document.getElementById('shareBtn');
    const confirmShareBtn = document.getElementById('confirmShareBtn');
    const cancelShareBtn = document.getElementById('cancelShareBtn');
    const closeShareModalBtn = document.getElementById('closeShareModalBtn');
    const expiresInSelect = document.getElementById('expiresInSelect');
    const customExpiresInput = document.getElementById('customExpiresInput');
    const sharePasswordInput = document.getElementById('sharePasswordInput');
    const shareResult = document.getElementById('shareResult');
    const shareOptions = document.getElementById('shareOptions');
    const shareLinkContainer = document.getElementById('shareLinkContainer');
    const copyLinkBtn = document.getElementById('copyLinkBtn');

    const previewModal = document.getElementById('previewModal');
    const modalContent = document.getElementById('modalContent');
    const closePreviewBtn = document.querySelector('#previewModal .close-button');

    const conflictModal = document.getElementById('conflictModal');
    const conflictMessage = document.getElementById('conflictMessage');
    const applyToAllCheckbox = document.getElementById('applyToAllCheckbox');
    const conflictRenameBtn = document.getElementById('conflictRenameBtn');
    const conflictOverwriteBtn = document.getElementById('conflictOverwriteBtn');
    const conflictSkipBtn = document.getElementById('conflictSkipBtn');
    const conflictCancelBtn = document.getElementById('conflictCancelBtn');

    // 修改密码相关 DOM
    const changePasswordModal = document.getElementById('changePasswordModal');
    const changePasswordBtn = document.getElementById('changePasswordBtn');
    const closeChangePasswordBtn = document.getElementById('closeChangePasswordBtn');
    const submitChangePasswordBtn = document.getElementById('submitChangePasswordBtn');
    const oldPasswordInput = document.getElementById('oldPasswordInput');
    const newPasswordInput = document.getElementById('newPasswordInput');
    
    // 解锁文件夹 DOM
    const unlockModal = document.getElementById('unlockModal');
    const unlockForm = document.getElementById('unlockForm');
    const unlockPasswordInput = document.getElementById('unlockPasswordInput');

    // --- 函数定义区 ---

    // 1. 任务管理器
    const TaskManager = {
        timer: null,
        show: (text, iconClass = 'fas fa-spinner') => {
            if (TaskManager.timer) clearTimeout(TaskManager.timer);
            if(taskStatusBar) taskStatusBar.classList.add('active');
            if(taskText) taskText.textContent = text;
            if(taskIcon) { taskIcon.className = `task-icon spinning ${iconClass}`; taskIcon.classList.add('spinning'); }
            if(taskProgress) taskProgress.style.width = '0%';
        },
        update: (percent, text) => {
            if(taskProgress) taskProgress.style.width = percent + '%';
            if(text && taskText) taskText.textContent = text;
        },
        success: (text = '完成') => {
            if(taskText) taskText.textContent = text;
            if(taskIcon) { taskIcon.className = 'task-icon fas fa-check-circle'; taskIcon.style.color = '#28a745'; }
            if(taskProgress) taskProgress.style.width = '100%';
            TaskManager.hide(2000);
        },
        error: (text = '失败') => {
            if(taskText) taskText.textContent = text;
            if(taskIcon) { taskIcon.className = 'task-icon fas fa-times-circle'; taskIcon.style.color = '#dc3545'; }
            TaskManager.hide(3000);
        },
        hide: (delay = 0) => {
            TaskManager.timer = setTimeout(() => {
                if(taskStatusBar) taskStatusBar.classList.remove('active');
                setTimeout(() => {
                    if(taskIcon) { taskIcon.style.color = ''; taskIcon.classList.remove('spinning'); }
                }, 300);
            }, delay);
        }
    };

    // 2. 冲突解决弹窗函数 (支持合并选项)
    let conflictMergeBtn = document.getElementById('conflictMergeBtn');

    // 动态注入合并按钮（修正版：适配 HTML 结构）
    function ensureMergeButton() {
        conflictMergeBtn = document.getElementById('conflictMergeBtn');
        if (conflictMergeBtn) return; // 已存在则跳过

        // 通过“重命名”按钮定位插入点
        const renameBtn = document.getElementById('conflictRenameBtn');
        if (renameBtn && renameBtn.parentNode) {
            conflictMergeBtn = document.createElement('button');
            conflictMergeBtn.id = 'conflictMergeBtn';
            conflictMergeBtn.className = 'btn full-width'; 
            conflictMergeBtn.style.backgroundColor = '#17a2b8';
            conflictMergeBtn.style.color = 'white';
            conflictMergeBtn.style.border = 'none';
            conflictMergeBtn.style.display = 'none'; // 默认隐藏
            conflictMergeBtn.innerHTML = '<i class="fas fa-code-branch"></i> 合并文件夹 (智能合并内容)';
            
            // 插入到重命名按钮之后
            renameBtn.parentNode.insertBefore(conflictMergeBtn, renameBtn.nextSibling);
        }
    }

    // 修改 showConflictModal 签名，增加 isFolder 参数
    function showConflictModal(message, isFolder = false) {
        ensureMergeButton();
        return new Promise((resolve) => {
            const modal = document.getElementById('conflictModal');
            const msgEl = document.getElementById('conflictMessage');
            const applyCheck = document.getElementById('applyToAllCheckbox');
            
            const btnRename = document.getElementById('conflictRenameBtn');
            const btnOverwrite = document.getElementById('conflictOverwriteBtn');
            const btnSkip = document.getElementById('conflictSkipBtn');
            const btnCancel = document.getElementById('conflictCancelBtn');

            if(msgEl) msgEl.textContent = message;
            if(modal) modal.style.display = 'block';
            
            if (applyCheck) {
                applyCheck.checked = false;
            }

            // 控制合并按钮显示
            if (conflictMergeBtn) {
                conflictMergeBtn.style.display = isFolder ? 'block' : 'none';
            }

            const cleanup = () => {
                if(modal) modal.style.display = 'none';
                if(btnRename) btnRename.onclick = null;
                if(btnOverwrite) btnOverwrite.onclick = null;
                if(btnSkip) btnSkip.onclick = null;
                if(btnCancel) btnCancel.onclick = null;
                if(conflictMergeBtn) conflictMergeBtn.onclick = null;
            };

            const handleChoice = (choice) => {
                const applyToAll = applyCheck ? applyCheck.checked : false;
                cleanup();
                resolve({ choice, applyToAll });
            };

            if(btnRename) btnRename.onclick = () => handleChoice('rename');
            if(btnOverwrite) btnOverwrite.onclick = () => handleChoice('overwrite');
            if(btnSkip) btnSkip.onclick = () => handleChoice('skip');
            if(btnCancel) btnCancel.onclick = () => handleChoice('cancel');
            if(conflictMergeBtn) conflictMergeBtn.onclick = () => handleChoice('merge');
        });
    }

    // 3. 右键菜单逻辑
    function showContextMenu(x, y) {
        if (!contextMenu) return;
        const menuWidth = 200; 
        // 回收站模式菜单项变多了（包含还原、永久删除或清空等），高度预留 120px 防止贴底被截断
        const menuHeight = isTrashMode ? 120 : 350; 
        
        // 边界防溢出检测：如果靠近屏幕右侧或底部，自动向左/向上弹
        if (x + menuWidth > window.innerWidth) x = window.innerWidth - menuWidth - 10;
        if (y + menuHeight > window.innerHeight) y = window.innerHeight - menuHeight - 10;
        
        // 确保不会贴出屏幕左上边缘
        if (x < 10) x = 10;
        if (y < 10) y = 10;

        contextMenu.style.top = `${y}px`;
        contextMenu.style.left = `${x}px`;
        contextMenu.style.display = 'flex';
        
        setTimeout(() => {
            document.addEventListener('click', () => {
                contextMenu.style.display = 'none';
            }, { once: true });
        }, 50);
    }

    function updateContextMenuState(hasSelection) {
        const count = selectedItems.size;
        const isSingle = count === 1;
        let firstType = null;
        if (isSingle) {
            const idStr = Array.from(selectedItems)[0];
            [firstType] = parseItemId(idStr);
        }

        const globalActions = document.querySelectorAll('.global-action');
        const itemActions = document.querySelectorAll('.item-action');
        const trashItemActions = document.querySelectorAll('.trash-item-action');
        const trashGlobalActions = document.querySelectorAll('.trash-global-action');

        // ==========================================
        // 1. 回收站模式逻辑
        // ==========================================
        if (isTrashMode) {
            // 隐藏普通模式的所有菜单
            globalActions.forEach(el => el.style.display = 'none');
            itemActions.forEach(el => el.style.display = 'none');

            if (hasSelection) {
                // 选中了回收站项目：显示“还原”、“永久删除”
                trashItemActions.forEach(el => el.style.display = 'flex');
                trashGlobalActions.forEach(el => el.style.display = 'none');
            } else {
                // 回收站空白区域：显示“清空回收站”、“退出回收站”
                trashItemActions.forEach(el => el.style.display = 'none');
                trashGlobalActions.forEach(el => el.style.display = 'flex');
            }

            const infoEl = document.getElementById('selectionInfo');
            if (infoEl) {
                if (count > 0) {
                    infoEl.style.display = 'block';
                    infoEl.textContent = `回收站已选中 ${count} 个项目`;
                } else {
                    infoEl.style.display = 'none';
                }
            }
            return;
        }

        // ==========================================
        // 2. 正常文件模式逻辑
        // ==========================================
        trashItemActions.forEach(el => el.style.display = 'none');
        trashGlobalActions.forEach(el => el.style.display = 'none');

        if (hasSelection) {
            globalActions.forEach(el => el.style.display = 'none');
            itemActions.forEach(el => el.style.display = 'flex');
            
            const setDisplay = (id, show) => {
                const btn = document.getElementById(id);
                if (btn) btn.style.display = show ? 'flex' : 'none';
            };
            
            setDisplay('openBtn', isSingle && firstType === 'folder');
            setDisplay('previewBtn', isSingle && firstType === 'file');
            setDisplay('editBtn', isSingle && firstType === 'file'); 
            setDisplay('downloadBtn', true);
            setDisplay('renameBtn', isSingle);
            setDisplay('shareBtn', isSingle);
            setDisplay('moveBtn', true); 
            setDisplay('lockBtn', isSingle && firstType === 'folder');
            
            const delBtn = document.getElementById('deleteBtn');
            if (delBtn) delBtn.innerHTML = '<i class="fas fa-trash-alt"></i> 删除';
        } else {
            globalActions.forEach(el => el.style.display = 'flex');
            itemActions.forEach(el => el.style.display = 'none');
        }
        
        const infoEl = document.getElementById('selectionInfo');
        if (infoEl) {
            if (count > 0) {
                infoEl.style.display = 'block';
                infoEl.textContent = `已选中 ${count} 个项目`;
            } else {
                infoEl.style.display = 'none';
            }
        }
    }

    function handleContextMenu(e, item) {
        e.preventDefault();
        e.stopPropagation();
        
        const id = getItemId(item);
        if (!selectedItems.has(id)) {
            if (!isMultiSelectMode && !e.ctrlKey) {
                selectedItems.clear();
                document.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
            }
            selectedItems.add(id);
            const gridEl = document.querySelector(`.grid-item[data-id="${id}"]`);
            if(gridEl) gridEl.classList.add('selected');
            const listEl = document.querySelector(`.list-row[data-id="${id}"]`);
            if(listEl) listEl.classList.add('selected');
        }
        
        updateContextMenuState(true);
        showContextMenu(e.clientX, e.clientY);
    }

    // 4. 渲染函数
    function createGridItem(item) {
        const div = document.createElement('div');
        div.className = 'grid-item item-card';
        if(isTrashMode) div.classList.add('deleted');
        div.dataset.id = getItemId(item);
        
        div.onclick = (e) => handleItemClick(e, item, div);
        div.oncontextmenu = (e) => handleContextMenu(e, item);
        div.ondblclick = () => handleItemDblClick(item);

        const iconClass = getIconClass(item);
        const iconColor = item.type === 'folder' ? '#fbc02d' : '#007bff';

        // --- 缩略图逻辑 ---
        let iconContent = `<i class="${iconClass}" style="color: ${iconColor};"></i>`;
        
        if (!isTrashMode && item.type === 'file' && item.mimetype) {
            const thumbUrl = `/api/thumbnail/${item.message_id}`;
            if (item.mimetype.startsWith('image/')) {
                iconContent = `<img src="${thumbUrl}" loading="lazy" alt="${escapeHtml(item.name)}" style="width:100%; height:100%; object-fit: cover; border-radius: 4px;" onerror="this.onerror=null; this.parentNode.innerHTML='<i class=\\'${iconClass}\\' style=\\'color: ${iconColor};\\'></i>'">`;
            } else if (item.mimetype.startsWith('video/')) {
                iconContent = `<video src="${thumbUrl}#t=0.1" preload="metadata" muted style="width:100%; height:100%; object-fit: cover; border-radius: 4px;" onloadeddata="this.pause()" onerror="this.onerror=null; this.parentNode.innerHTML='<i class=\\'${iconClass}\\' style=\\'color: ${iconColor};\\'></i>'"></video>`;
            }
        }

        div.innerHTML = `
            <div class="item-icon">${iconContent}${item.is_locked ? '<i class="fas fa-lock lock-badge"></i>' : ''}</div>
            <div class="item-info"><h5 title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h5></div>
            ${isMultiSelectMode ? '<div class="select-checkbox"><i class="fas fa-check"></i></div>' : ''}
        `;
        if (selectedItems.has(getItemId(item))) div.classList.add('selected');
        return div;
    }

    function createListItem(item) {
        const tr = document.createElement('tr');
        tr.className = 'list-row list-item';
        if(isTrashMode) tr.classList.add('deleted');
        tr.dataset.id = getItemId(item);
        
        tr.onclick = (e) => handleItemClick(e, item, tr);
        tr.oncontextmenu = (e) => handleContextMenu(e, item);
        tr.ondblclick = () => handleItemDblClick(item);

        const iconClass = getIconClass(item);
        const dateStr = item.date ? new Date(item.date).toLocaleString() : (item.deleted_at ? new Date(item.deleted_at).toLocaleString() : '-');
        const sizeStr = item.size !== undefined ? formatSize(item.size) : '-';

        tr.innerHTML = `
            <td><div class="list-icon"><i class="${iconClass}" style="color: ${item.type === 'folder' ? '#fbc02d' : '#555'}"></i></div></td>
            <td><div class="list-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div></td>
            <td>${sizeStr}</td>
            <td>${dateStr}</td>
        `;
        if (selectedItems.has(getItemId(item))) tr.classList.add('selected');
        return tr;
    }

    function renderItems(itemsToRender) {
        if(itemGrid) itemGrid.innerHTML = '';
        if(itemListBody) itemListBody.innerHTML = '';
        if (itemsToRender.length === 0) {
            if(itemGrid) itemGrid.innerHTML = '<div class="empty-folder" style="text-align:center; padding:50px; color:#999;"><i class="fas fa-folder-open" style="font-size:48px; margin-bottom:10px;"></i><p>此位置为空</p></div>';
            if(itemListBody) itemListBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:20px; color:#999;">为空</td></tr>`;
            return;
        }
        itemsToRender.forEach(item => {
            if(itemGrid) itemGrid.appendChild(createGridItem(item));
            if(itemListBody) itemListBody.appendChild(createListItem(item));
        });
    }

    // 5. 其他逻辑函数
    
    // 排序核心逻辑
    function applySort() {
        if (!items || items.length === 0) {
            renderItems([]);
            return;
        }

        items.sort((a, b) => {
            let valA, valB;
            
            // 提取比较值
            if (sortState.field === 'name') {
                valA = a.name || '';
                valB = b.name || '';
                // 中文名称排序
                return sortState.direction === 'asc' 
                    ? valA.localeCompare(valB, "zh-CN", { numeric: true }) 
                    : valB.localeCompare(valA, "zh-CN", { numeric: true });
            } 
            else if (sortState.field === 'size') {
                // 文件夹在前，同类型按大小
                if (a.type !== b.type) {
                     return a.type === 'folder' ? -1 : 1;
                }
                valA = a.size || 0;
                valB = b.size || 0;
            } 
            else if (sortState.field === 'date') {
                valA = new Date(a.date || a.deleted_at || 0).getTime();
                valB = new Date(b.date || b.deleted_at || 0).getTime();
            }

            // 通用数字比较
            if (valA < valB) return sortState.direction === 'asc' ? -1 : 1;
            if (valA > valB) return sortState.direction === 'asc' ? 1 : -1;
            return 0;
        });

        renderItems(items);
        updateSortIcons();
    }

    // 更新表头图标 UI
    function updateSortIcons() {
        document.querySelectorAll('.sortable').forEach(th => {
            const field = th.dataset.sort;
            const icon = th.querySelector('.sort-icon');
            
            if (!icon) return;

            // 重置样式
            th.classList.remove('active');
            icon.className = 'fas fa-sort sort-icon'; // 默认双向箭头

            // 设置当前激活项
            if (field === sortState.field) {
                th.classList.add('active');
                if (sortState.direction === 'asc') {
                    icon.className = 'fas fa-sort-up sort-icon';
                } else {
                    icon.className = 'fas fa-sort-down sort-icon';
                }
            }
        });
    }

    async function updateQuota() {
        try {
            const res = await axios.get('/api/user/quota');
            const { max, used } = res.data;
            if (quotaUsedEl) quotaUsedEl.textContent = formatSize(used);
            if (quotaMaxEl) quotaMaxEl.textContent = max == 0 ? '无限' : formatSize(max);
            if (quotaBar) {
                if (max > 0) {
                    const percent = Math.min(100, (used / max) * 100);
                    quotaBar.style.width = percent + '%';
                } else {
                    quotaBar.style.width = '0%'; 
                }
            }
        } catch (e) {
            console.error('更新配额失败:', e);
        }
    }

    function updateFolderSelectForUpload(folders) {
        if(!folderSelect) return;
        // 修改：使用 getDisplayName 显示根目录
        const rootName = getDisplayName('/'); 
        folderSelect.innerHTML = `<option value="${currentFolderId}">当前文件夹</option>`;
        items.forEach(item => {
            if(item.type === 'folder') {
                const op = document.createElement('option');
                op.value = item.encrypted_id;
                op.textContent = getDisplayName(item.name);
                folderSelect.appendChild(op);
            }
        });
    }

    function renderBreadcrumb() {
        if(isTrashMode) return; 
        if(!breadcrumb) return;
        breadcrumb.innerHTML = '';
        
        // 修改：根节点文字改为 "根目录"
        const rootLi = document.createElement('a');
        rootLi.href = '#';
        rootLi.innerHTML = '<i class="fas fa-home"></i> 根目录';
        
        rootLi.onclick = (e) => { e.preventDefault(); if(currentPath.length > 0) loadFolder(currentPath[0].encrypted_id); };
        breadcrumb.appendChild(rootLi);
        
        // 修改：从索引 1 开始遍历，跳过已被手动添加的根目录
        for (let i = 1; i < currentPath.length; i++) {
            const folder = currentPath[i];
            const sep = document.createElement('span');
            sep.className = 'separator'; sep.textContent = '/';
            breadcrumb.appendChild(sep);
            
            const a = document.createElement('a');
            a.textContent = getDisplayName(folder.name); // 使用格式化后的名称
            
            if (i === currentPath.length - 1) { 
                a.classList.add('active'); 
            } else { 
                a.href = '#'; 
                a.onclick = (e) => { e.preventDefault(); loadFolder(folder.encrypted_id); }; 
            }
            breadcrumb.appendChild(a);
        }
    }

    async function loadFolder(encryptedId) {
        if (!encryptedId && !isTrashMode) return;
        isTrashMode = false;
        if(trashBanner) trashBanner.style.display = 'none';
        selectedItems.clear();
        updateContextMenuState(false);
        try {
            const res = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
            const data = res.data;
            items = [...data.contents.folders, ...data.contents.files];
            currentPath = data.path;
            renderBreadcrumb();
            
            // 在渲染前应用排序
            applySort();

            updateFolderSelectForUpload(data.contents.folders);
            const newUrl = `/view/${encryptedId}`;
            if (window.location.pathname !== newUrl) {
                window.history.pushState({ id: encryptedId }, '', newUrl);
            }
            currentFolderId = encryptedId;
            if (searchInput) searchInput.value = '';
        } catch (error) {
            // --- 核心修复：捕获 403 锁定错误 ---
            if (error.response && error.response.status === 403 && error.response.data.error === 'LOCKED') {
                pendingUnlockFolderId = encryptedId;
                // 清空上一目录的内容，避免在锁定目录下继续显示旧数据
                items = [];
                currentPath = [];
                selectedItems.clear();
                if (breadcrumb) breadcrumb.innerHTML = '';
                if (itemGrid) itemGrid.innerHTML = '<div class="empty-state" style="text-align:center;padding:40px;color:#666;"><i class="fas fa-lock" style="font-size:40px;margin-bottom:12px;"></i><div>该文件夹已加密，请先解锁</div></div>';
                if(unlockModal) {
                    unlockModal.style.display = 'block';
                    if(unlockPasswordInput) {
                        unlockPasswordInput.value = '';
                        unlockPasswordInput.focus();
                    }
                }
                return; // 停止加载，等待用户解锁
            }
            // ------------------------------------

            console.error(error);
            const msg = error.response?.data?.message || error.message;
            if (error.response && error.response.status === 400 && msg.includes('无效 ID')) {
                 window.location.href = '/'; 
                 return;
            }
            if(itemGrid) itemGrid.innerHTML = `<div class="error-msg" style="text-align:center; padding:20px; color:#dc3545;">加载失败: ${msg}</div>`;
        }
    }

    async function loadTrash() {
        isTrashMode = true;
        currentFolderId = null;
        selectedItems.clear();
        updateContextMenuState(false);
        if(trashBanner) trashBanner.style.display = 'flex';
        
        breadcrumb.innerHTML = `
            <span><i class="fas fa-trash-restore"></i> 回收站</span>
            <a href="#" id="exitTrashLink" style="margin-left:15px; font-size:0.9rem; color:#007bff; text-decoration:none; cursor:pointer;">
                <i class="fas fa-sign-out-alt"></i> 退出回收站
            </a>
        `;
        
        setTimeout(() => {
            const exitLink = document.getElementById('exitTrashLink');
            if(exitLink) {
                exitLink.onclick = (e) => {
                    e.preventDefault();
                    window.location.reload(); 
                };
            }
        }, 0);
        
        try {
            const res = await axios.get('/api/trash');
            items = [...res.data.folders, ...res.data.files];
            renderItems(items);
        } catch (e) {
            alert('加载回收站失败: ' + (e.response?.data?.message || e.message));
        }
    }

    function handleItemClick(e, item, el) {
        const id = getItemId(item);
        if (e.ctrlKey || isMultiSelectMode) {
            if (selectedItems.has(id)) { selectedItems.delete(id); el.classList.remove('selected'); } 
            else { selectedItems.add(id); el.classList.add('selected'); }
        } else {
            document.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
            selectedItems.clear(); selectedItems.add(id); el.classList.add('selected');
        }
        updateContextMenuState(true);
    }

    function handleItemDblClick(item) {
        if(isTrashMode) return;
        if (item.type === 'folder') { loadFolder(item.encrypted_id); } 
        else { 
            TaskManager.show('正在请求下载...', 'fas fa-download');
            setTimeout(() => TaskManager.success('下载已开始'), 2000);
            const ext = item.name ? item.name.split('.').pop().toLowerCase() : '';
            if (['txt', 'md', 'js', 'html', 'css', 'json', 'xml', 'py', 'java', 'c', 'cpp', 'h', 'log', 'ini', 'conf'].includes(ext)) {
                 window.open(`/editor.html?id=${item.message_id}&name=${encodeURIComponent(item.name)}`, '_blank');
            } else { window.open(`/download/proxy/${item.message_id}`, '_blank'); }
        }
    }

    // --- 事件绑定区 ---
    
    // 表头排序点击事件
    document.querySelectorAll('.sortable').forEach(th => {
        th.addEventListener('click', () => {
            const field = th.dataset.sort;
            if (sortState.field === field) {
                // 如果点击当前排序列，切换方向
                sortState.direction = sortState.direction === 'asc' ? 'desc' : 'asc';
            } else {
                // 如果点击新列，默认升序
                sortState.field = field;
                sortState.direction = 'asc';
            }
            applySort();
        });
    });

    // 背景右键
    const mainContent = document.querySelector('.main-content');
    if (mainContent) {
        mainContent.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            selectedItems.clear();
            document.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
            updateContextMenuState(false);
            showContextMenu(e.clientX, e.clientY);
        });
    }

    if(trashBtn) trashBtn.addEventListener('click', loadTrash);
    // =========================================================================
    // 回收站与文件操作：封装为独立公共函数 (可同时供顶部按钮和右键菜单调用)
    // =========================================================================

    // 1. 公共函数：执行还原
    async function executeRestore() {
        if (selectedItems.size === 0) return alert('请先选择要还原的项目');
        
        const files = []; const folders = [];
        selectedItems.forEach(id => { 
            const [type, realId] = parseItemId(id); 
            if (type === 'file') files.push(realId); 
            else folders.push(realId); 
        });

        let conflictMode = 'rename'; 

        try {
            TaskManager.show('正在检查冲突...', 'fas fa-spinner');
            const checkRes = await axios.post('/api/trash/check', { files, folders });
            const { conflicts } = checkRes.data;

            if (conflicts && conflicts.length > 0) {
                const conflictNames = conflicts.slice(0, 3).join(', ');
                const moreText = conflicts.length > 3 ? ` 等 ${conflicts.length} 个项目` : '';
                const msg = `还原的目标位置已存在同名项目: "${conflictNames}"${moreText}。`;

                const result = await showConflictModal(msg);
                
                if (result.choice === 'cancel') {
                    TaskManager.hide();
                    return;
                }
                conflictMode = result.choice;
            }

            TaskManager.show('正在还原...', 'fas fa-trash-restore');
            await axios.post('/api/trash/restore', { 
                files, 
                folders, 
                conflictMode: conflictMode 
            }); 
            
            selectedItems.clear(); 
            loadTrash(); 
            updateQuota(); 
            TaskManager.success('还原成功');
        } catch (error) { 
            TaskManager.error('还原失败'); 
            alert('还原失败: ' + (error.response?.data?.message || error.message)); 
        }
    }

    // 2. 公共函数：执行永久删除
    async function executeDeleteForever() {
        if (selectedItems.size === 0) return alert('请先选择要删除的项目');
        if (!confirm('确定要永久删除选中的项目吗？此操作无法撤销！')) return;
        
        const files = []; const folders = [];
        selectedItems.forEach(id => { 
            const [type, realId] = parseItemId(id); 
            if (type === 'file') files.push(realId); 
            else folders.push(realId); 
        });

        try { 
            TaskManager.show('正在永久删除...', 'fas fa-times');
            await axios.post('/api/delete', { files, folders, permanent: true }); 
            selectedItems.clear(); 
            loadTrash(); 
            updateQuota(); 
            TaskManager.success('已永久删除');
        } catch (error) { 
            TaskManager.error('操作失败'); 
            alert('永久删除失败'); 
        }
    }

    // 3. 公共函数：执行清空回收站
    async function executeEmptyTrash() {
        if (!confirm('确定要清空回收站吗？此操作无法撤销。')) return;
        try {
            TaskManager.show('正在清空回收站...');
            await axios.post('/api/trash/empty');
            TaskManager.success('回收站已清空');
            loadTrash();
            updateQuota();
        } catch(e) { 
            TaskManager.error('清空失败'); 
            alert('操作失败'); 
        }
    }

    // 4. 公共函数：退出回收站 (回到根目录)
    function executeExitTrash() {
        window.location.href = '/';
    }

    // =========================================================================
    // 事件监听绑定 (同时绑定：顶部黄色横幅按钮 + 右键上下文菜单按钮)
    // =========================================================================

    // 绑定「还原」
    if (restoreBtn) restoreBtn.addEventListener('click', executeRestore);
    const ctxRestoreBtn = document.getElementById('ctxRestoreBtn');
    if (ctxRestoreBtn) ctxRestoreBtn.addEventListener('click', executeRestore);

    // 绑定「永久删除」
    if (deleteForeverBtn) deleteForeverBtn.addEventListener('click', executeDeleteForever);
    const ctxDeleteForeverBtn = document.getElementById('ctxDeleteForeverBtn');
    if (ctxDeleteForeverBtn) ctxDeleteForeverBtn.addEventListener('click', executeDeleteForever);

    // 绑定「清空回收站」
    if (emptyTrashBtn) emptyTrashBtn.addEventListener('click', executeEmptyTrash);
    const ctxEmptyTrashBtn = document.getElementById('ctxEmptyTrashBtn');
    if (ctxEmptyTrashBtn) ctxEmptyTrashBtn.addEventListener('click', executeEmptyTrash);

    // 绑定「退出回收站」
    const ctxExitTrashBtn = document.getElementById('ctxExitTrashBtn');
    if (ctxExitTrashBtn) ctxExitTrashBtn.addEventListener('click', executeExitTrash);

    // 正常模式：新建文件夹 / 新建文本
    if (ctxCreateFolderBtn) ctxCreateFolderBtn.addEventListener('click', async () => {
        const name = prompt('请输入新文件夹名称:');
        if (name && name.trim()) {
            try {
                await axios.post('/api/folder/create', { name: name.trim(), parentId: currentFolderId });
                loadFolder(currentFolderId);
            } catch (error) { alert('创建失败'); }
        }
    });

    if (ctxCreateFileBtn) ctxCreateFileBtn.addEventListener('click', async () => {
        const filename = prompt('请输入文件名 (例如: note.txt):', 'new_file.txt');
        if (!filename || !filename.trim()) return;
        const emptyFile = new File([""], filename.trim(), { type: "text/plain" });
        const fileObj = { file: emptyFile, path: '' };
        await executeUpload([fileObj], currentFolderId);
    });

    // 正常模式：普通移入回收站删除
    if (deleteBtn) deleteBtn.addEventListener('click', async () => {
        if (selectedItems.size === 0) return;
        if (!confirm(`确定要删除选中的 ${selectedItems.size} 个项目吗？`)) return;
        const files = []; const folders = [];
        selectedItems.forEach(id => { 
            const [type, realId] = parseItemId(id); 
            if (type === 'file') files.push(realId); 
            else folders.push(realId); 
        });
        try { 
            TaskManager.show('正在删除...', 'fas fa-trash');
            await axios.post('/api/delete', { files, folders, permanent: false }); 
            selectedItems.clear(); 
            loadFolder(currentFolderId); 
            updateQuota(); 
            TaskManager.success('删除成功');
        } catch (error) { 
            TaskManager.error('删除失败'); 
            alert('删除失败'); 
        }
    });

    if(renameBtn) renameBtn.addEventListener('click', async () => {
        if (selectedItems.size !== 1) return;
        const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr); const item = items.find(i => getItemId(i) === idStr);
        if (!item) return;
        const newName = prompt('重命名:', item.name);
        if (newName && newName !== item.name) {
            try { await axios.post('/api/rename', { type, id, name: newName }); loadFolder(currentFolderId); } catch (error) { alert('重命名失败'); }
        }
    });
    
    if(downloadBtn) downloadBtn.addEventListener('click', async () => {
        if (selectedItems.size === 0) return;

        // 1. 检查 JSZip 库
        if (typeof JSZip === 'undefined') {
            alert('打包组件 (JSZip) 尚未加载成功，请检查网络连接或刷新页面重试。');
            return;
        }

        const selectedList = [];
        selectedItems.forEach(idStr => {
            const [type, id] = parseItemId(idStr);
            const item = items.find(i => getItemId(i) === idStr);
            if (item) selectedList.push({ type, id, item });
        });

        // 场景一：单文件直接调用原生下载（不走任何内存打包，绝不卡死）
        if (selectedList.length === 1 && selectedList[0].type === 'file') {
            const item = selectedList[0].item;
            TaskManager.show('正在请求下载...', 'fas fa-download');
            setTimeout(() => TaskManager.success('下载已开始'), 1500);
            window.open(`/download/proxy/${item.message_id}`, '_blank');
            return;
        }

        try {
            TaskManager.show('正在扫描文件结构与体积...', 'fas fa-search');
            const filesToZip = []; 
            let totalEstimatedBytes = 0;

            // 递归遍历文件与文件夹，同时累加预估体积
            async function traverse(targetId, targetType, currentPath, targetName) {
                if (targetType === 'file') {
                    // 单个文件寻找对象信息
                    const matchedItem = items.find(i => String(i.message_id) === String(targetId));
                    const fileSize = matchedItem ? (matchedItem.size || 0) : 0;
                    totalEstimatedBytes += fileSize;

                    filesToZip.push({
                        path: currentPath + targetName,
                        id: targetId,
                        size: fileSize
                    });
                } else {
                    const folderPath = currentPath + targetName + '/';
                    try {
                        const res = await axios.get(`/api/folder/${targetId}?t=${Date.now()}`);
                        const contents = res.data.contents;
                        
                        if (contents && contents.files) {
                            for (const f of contents.files) {
                                const fSize = f.size || 0;
                                totalEstimatedBytes += fSize;
                                filesToZip.push({
                                    path: folderPath + (f.name || f.fileName),
                                    id: f.message_id,
                                    size: fSize
                                });
                            }
                        }
                        if (contents && contents.folders) {
                            for (const d of contents.folders) {
                                await traverse(d.encrypted_id, 'folder', folderPath, d.name);
                            }
                        }
                    } catch (e) {
                        console.error(`读取文件夹 [${targetName}] 失败:`, e);
                    }
                }
            }

            for (const itemObj of selectedList) {
                let targetId = itemObj.id;
                if (itemObj.type === 'folder' && itemObj.item.encrypted_id) {
                    targetId = itemObj.item.encrypted_id;
                }
                await traverse(targetId, itemObj.type, '', itemObj.item.name || itemObj.item.fileName);
            }

            if (filesToZip.length === 0) {
                TaskManager.error('无可下载文件(目标文件夹为空)');
                alert('无可下载文件或目标文件夹为空！');
                return;
            }

            // 【防线一：总体积过大强预警拦截】
            const MAX_SAFE_SIZE = 300 * 1024 * 1024; // 300MB
            const totalSizeStr = formatSize(totalEstimatedBytes);

            if (totalEstimatedBytes > MAX_SAFE_SIZE) {
                const continueDownload = confirm(
                    `【高内存警告】\n\n您准备打包的文件总大小约为: ${totalSizeStr}。\n` +
                    `受限于浏览器内存限制，前端打包超过 300MB 的文件极易造成网页卡死或无响应崩溃！\n\n` +
                    `建议：进入文件夹，对大文件进行单独点击下载。\n\n仍然要冒险尝试打包吗？`
                );
                if (!continueDownload) {
                    TaskManager.hide();
                    return;
                }
            } else {
                if (!confirm(`即将打包下载 ${filesToZip.length} 个文件 (总计约 ${totalSizeStr})，是否继续？`)) {
                    TaskManager.hide();
                    return;
                }
            }

            // 开始逐个下载文件流
            const zip = new JSZip();
            let downloadedCount = 0;
            const total = filesToZip.length;

            for (let i = 0; i < total; i++) {
                const fileInfo = filesToZip[i];
                const fileNameOnly = fileInfo.path.split('/').pop();
                TaskManager.show(`[${i + 1}/${total}] 准备下载: ${fileNameOnly}`, 'fas fa-download');

                try {
                    const response = await axios.get(`/download/proxy/${fileInfo.id}`, { 
                        responseType: 'blob',
                        timeout: 300000, // 【防线二：设置 5 分钟超时兜底，防止远端连接永远挂死】
                        onDownloadProgress: (progressEvent) => {
                            if (progressEvent.total) {
                                const percentCompleted = Math.round((progressEvent.loaded * 100) / progressEvent.total);
                                const loadedStr = formatSize(progressEvent.loaded);
                                const totalStr = formatSize(progressEvent.total);
                                TaskManager.update(
                                    Math.round((i / total) * 100 + (percentCompleted / total)),
                                    `[${i + 1}/${total}] 下载中: ${fileNameOnly} (${loadedStr}/${totalStr})`
                                );
                            }
                        }
                    });
                    
                    zip.file(fileInfo.path, response.data);
                    downloadedCount++;

                    // 【防线三：主动让渡主线程 50 毫秒，允许浏览器渲染 UI、排空 GC，防止标签页假死】
                    await new Promise(resolve => setTimeout(resolve, 50));

                } catch (e) {
                    console.error(`下载文件 ${fileInfo.path} 失败:`, e);
                    zip.file(fileInfo.path + ".error.txt", "下载失败: " + (e.message || '网络错误'));
                }
            }

            // 生成 ZIP 文件 (STORE 模式仅打包不压缩，极快且几乎不占 CPU)
            TaskManager.show('正在组装压缩包(请勿关闭网页)...', 'fas fa-cog fa-spin');
            
            const zipContent = await zip.generateAsync({ 
                type: "blob",
                compression: "STORE"
            }, (metadata) => {
                TaskManager.update(metadata.percent.toFixed(0), `组装中 ${metadata.percent.toFixed(0)}%`);
            });

            // 触发保存
            const zipFilename = selectedList.length === 1 
                ? `${selectedList[0].item.name || 'download'}.zip` 
                : `batch_download_${Date.now()}.zip`;

            const customSaveAs = (typeof saveAs === 'function') 
                ? saveAs 
                : (window.saveAs || (window.FileSaver && window.FileSaver.saveAs));

            let isSavedByFileSaver = false;

            if (typeof customSaveAs === 'function') {
                try {
                    customSaveAs(zipContent, zipFilename);
                    isSavedByFileSaver = true;
                } catch (saveErr) {
                    console.warn('FileSaver 失败，切换原生保存:', saveErr);
                }
            }

            if (!isSavedByFileSaver) {
                const blobUrl = URL.createObjectURL(zipContent);
                const downloadLink = document.createElement('a');
                downloadLink.href = blobUrl;
                downloadLink.download = zipFilename;
                downloadLink.style.display = 'none';
                document.body.appendChild(downloadLink);
                downloadLink.click();
                document.body.removeChild(downloadLink);
                setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
            }
            
            TaskManager.success('打包下载完成');

        } catch (error) {
            console.error('打包过程发生异常:', error);
            TaskManager.error('打包失败: ' + error.message);
            alert(`打包下载失败: ${error.message}`);
        }
    });

    // --- [修复补全] 编辑按钮点击事件 ---
    if (editBtn) {
        editBtn.addEventListener('click', () => {
            if (selectedItems.size !== 1) return;
            const idStr = Array.from(selectedItems)[0]; 
            const [type, id] = parseItemId(idStr); 
            const item = items.find(i => getItemId(i) === idStr);
            
            if (type !== 'file' || !item) return;

            // 支持在线编辑的常见文本文件后缀扩展名
            const editableExtensions = [
                'txt', 'md', 'js', 'html', 'css', 'json', 'xml', 'py', 'java', 
                'c', 'cpp', 'h', 'log', 'ini', 'conf', 'sh', 'yaml', 'yml', 'sql', 'toml'
            ];
            const ext = item.name ? item.name.split('.').pop().toLowerCase() : '';
            
            if (editableExtensions.includes(ext)) {
                // 打开内置在线编辑器页面
                window.open(`/editor.html?id=${item.message_id}&name=${encodeURIComponent(item.name)}`, '_blank');
            } else {
                alert(`文件类型 (.${ext || '未知'}) 不支持在线编辑，仅支持文本类文件。`);
            }
        });
    }
    
    if(openBtn) openBtn.addEventListener('click', () => {
         if (selectedItems.size !== 1) return;
         const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr);
         if (type === 'folder') {
             const item = items.find(i => getItemId(i) === idStr);
             if(item) loadFolder(item.encrypted_id);
         }
    });
    
    if(previewBtn) previewBtn.addEventListener('click', async () => {
        if (selectedItems.size !== 1) return;
        const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr); const item = items.find(i => getItemId(i) === idStr);
        if (!item || type !== 'file') return;
        const ext = item.name.split('.').pop().toLowerCase();
        const downloadUrl = `/download/proxy/${id}`;
        
        TaskManager.show('正在加载预览...', 'fas fa-eye');
        let content = '';
        if (['jpg','jpeg','png','gif','webp','svg'].includes(ext)) content = `<img src="${downloadUrl}" style="max-width:100%; max-height:80vh;">`;
        else if (['mp4','webm'].includes(ext)) content = `<video src="${downloadUrl}" controls style="max-width:100%; max-height:80vh;"></video>`;
        else if (['mp3','wav','ogg','flac'].includes(ext)) content = `<audio src="${downloadUrl}" controls></audio>`;
        else if (['txt','md','json','js','css','html','xml','log'].includes(ext)) {
             try {
                 if(modalContent) modalContent.innerHTML = '<p>正在加载...</p>'; 
                 if(previewModal) previewModal.style.display = 'flex';
                 const res = await axios.get(downloadUrl, { responseType: 'text' });
                 content = `<pre>${escapeHtml(res.data)}</pre>`;
             } catch(e) { content = `<p style="color:red">无法预览: ${e.message}</p>`; }
        } else content = `<div class="no-preview"><i class="fas fa-file" style="font-size:48px;margin-bottom:20px;"></i><p>不支持预览</p><a href="${downloadUrl}" class="upload-link-btn">下载文件</a></div>`;
        
        TaskManager.success('预览就绪');
        if(modalContent) modalContent.innerHTML = content; 
        if(previewModal) previewModal.style.display = 'flex';
    });
    if(closePreviewBtn) closePreviewBtn.onclick = () => previewModal.style.display = 'none';
    
    if(lockBtn) lockBtn.addEventListener('click', async () => {
        if (selectedItems.size !== 1) return;
        const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr);
        if (type !== 'folder') return;
        
        const item = items.find(i => getItemId(i) === idStr);
        
        let oldPassword = '';
        let newPassword = '';

        // 分情况处理交互逻辑
        if (item.is_locked) {
            // 情况 A: 文件夹已加密 -> 需要先验证原密码
            oldPassword = prompt('【安全验证】\n该文件夹已加密，请先输入原密码进行验证:');
            if (oldPassword === null) return; // 用户点击取消
            if (!oldPassword) return alert('原密码不能为空');

            newPassword = prompt('【验证通过】\n- 输入新密码可修改\n- 留空并确定将【移除密码】(解密文件夹):');
            if (newPassword === null) return; // 用户点击取消
        } else {
            // 情况 B: 文件夹未加密 -> 直接设置新密码
            newPassword = prompt('设置文件夹密码:');
            if (newPassword === null) return; // 用户点击取消
        }

        try { 
            // 发送请求，包含 oldPassword (如果是加密状态)
            await axios.post('/api/folder/lock', { 
                folderId: item.encrypted_id, 
                password: newPassword,
                oldPassword: oldPassword 
            }); 
            
            if (item.is_locked && !newPassword) {
                alert('密码已移除，文件夹已解密。');
            } else if (item.is_locked && newPassword) {
                alert('密码修改成功。');
            } else {
                alert('文件夹加密成功。');
            }
            loadFolder(currentFolderId); 
        } catch (e) { 
            alert('操作失败: ' + (e.response?.data?.message || e.message)); 
        }
    });

    if(viewSwitchBtn) viewSwitchBtn.addEventListener('click', () => {
        viewMode = viewMode === 'grid' ? 'list' : 'grid';
        localStorage.setItem('viewMode', viewMode);
        updateViewModeUI();
        renderItems(items);
    });
    
    if(searchForm) searchForm.addEventListener('submit', async (e) => {
        e.preventDefault(); const q = searchInput.value.trim(); if(!q) return loadFolder(currentFolderId);
        try {
            const res = await axios.get(`/api/search?q=${encodeURIComponent(q)}`);
            items = [...res.data.folders, ...res.data.files];
            renderItems(items);
            if(breadcrumb) breadcrumb.innerHTML = '<span><i class="fas fa-search"></i> 搜索结果</span><a href="#" onclick="location.reload()" style="margin-left:10px;">退出搜索</a>';
        } catch(e) { alert('搜索失败'); }
    });

    if(document.getElementById('logoutBtn')) document.getElementById('logoutBtn').addEventListener('click', () => window.location.href = '/logout');
    
    if(document.getElementById('multiSelectToggleBtn')) document.getElementById('multiSelectToggleBtn').addEventListener('click', () => {
        isMultiSelectMode = !isMultiSelectMode;
        document.body.classList.toggle('selection-mode-active', isMultiSelectMode);
        document.getElementById('multiSelectToggleBtn').classList.toggle('active', isMultiSelectMode);
        renderItems(items); if(contextMenu) contextMenu.style.display = 'none';
    });
    
    if(document.getElementById('selectAllBtn')) document.getElementById('selectAllBtn').addEventListener('click', () => {
        if (selectedItems.size === items.length) { selectedItems.clear(); document.querySelectorAll('.selected').forEach(el => el.classList.remove('selected')); } 
        else { items.forEach(item => selectedItems.add(getItemId(item))); document.querySelectorAll('.item-card, .list-item').forEach(el => el.classList.add('selected')); }
        updateContextMenuState(true); if(contextMenu) contextMenu.style.display = 'none';
    });

    if(shareBtn) {
        shareBtn.addEventListener('click', () => {
            if (selectedItems.size !== 1) return alert('一次只能分享一个项目');
            shareModal.style.display = 'block';
            if(shareOptions) shareOptions.style.display = 'block';
            if(shareResult) shareResult.style.display = 'none';
            if(sharePasswordInput) sharePasswordInput.value = '';
            if(expiresInSelect) expiresInSelect.value = '24h';
            if(customExpiresInput) customExpiresInput.style.display = 'none';
        });
    }

    if(closeShareModalBtn) closeShareModalBtn.addEventListener('click', () => shareModal.style.display = 'none');
    if(cancelShareBtn) cancelShareBtn.addEventListener('click', () => shareModal.style.display = 'none');

    if(expiresInSelect) expiresInSelect.addEventListener('change', (e) => {
        if(customExpiresInput) customExpiresInput.style.display = e.target.value === 'custom' ? 'block' : 'none';
    });

    if(confirmShareBtn) confirmShareBtn.addEventListener('click', async () => {
        const itemStr = Array.from(selectedItems)[0];
        const [type, id] = parseItemId(itemStr); 
        const password = sharePasswordInput ? sharePasswordInput.value : '';
        const expiresIn = expiresInSelect ? expiresInSelect.value : '24h';
        
        let customExpiresAt = null;
        if (expiresIn === 'custom' && customExpiresInput) {
            const val = customExpiresInput.value;
            if (!val) return alert('请选择过期时间');
            customExpiresAt = new Date(val).getTime();
        }

        try {
            confirmShareBtn.disabled = true;
            confirmShareBtn.textContent = '生成中...';
            const res = await axios.post('/api/share/create', { itemId: id, itemType: type, expiresIn, password, customExpiresAt });
            if (res.data.success) {
                if(shareOptions) shareOptions.style.display = 'none';
                if(shareResult) shareResult.style.display = 'block';
                const fullLink = window.location.origin + res.data.link;
                if(shareLinkContainer) shareLinkContainer.textContent = fullLink;
                if(copyLinkBtn) copyLinkBtn.dataset.link = fullLink;
            } else { alert('生成失败: ' + res.data.message); }
        } catch (e) { alert('请求失败: ' + e.message); } 
        finally { confirmShareBtn.disabled = false; confirmShareBtn.textContent = '生成链接'; }
    });

    if(copyLinkBtn) copyLinkBtn.addEventListener('click', () => {
        const link = copyLinkBtn.dataset.link;
        navigator.clipboard.writeText(link).then(() => {
            const originalText = copyLinkBtn.textContent;
            copyLinkBtn.textContent = '已复制!';
            copyLinkBtn.classList.add('success-btn');
            setTimeout(() => { copyLinkBtn.textContent = originalText; copyLinkBtn.classList.remove('success-btn'); }, 2000);
        });
    });

    // 移动功能
    if (moveBtn) {
        moveBtn.addEventListener('click', () => {
            if (selectedItems.size === 0) return;
            selectedMoveTargetId = null;
            confirmMoveBtn.disabled = true;
            moveModal.style.display = 'block';
            loadFolderTree();
        });
    }
    
    if(cancelMoveBtn) cancelMoveBtn.addEventListener('click', () => moveModal.style.display = 'none');

    async function loadFolderTree() {
        if(folderTree) folderTree.innerHTML = '<div style="padding:10px;color:#666;">加载中...</div>';
        try {
            const res = await axios.get('/api/folders');
            renderFolderTree(res.data);
        } catch (e) {
            if(folderTree) folderTree.innerHTML = `<div style="color:red;padding:10px;">加载失败: ${e.message}</div>`;
        }
    }
    function renderFolderTree(folders) {
        const movingFolderIds = new Set();
        selectedItems.forEach(itemStr => {
            const [type, id] = parseItemId(itemStr);
            if (type === 'folder') {
                const matched = folders.find(f => f.encrypted_id === id || f.id == id);
                if(matched) movingFolderIds.add(matched.id);
            }
        });

        const map = {};
        let root = null;
        folders.forEach(f => { f.children = []; map[f.id] = f; });
        folders.forEach(f => {
            if (f.parent_id && map[f.parent_id]) map[f.parent_id].children.push(f);
            else if(!root) root = f; 
        });
        if (!root && folders.length > 0) root = folders[0]; 

        folderTree.innerHTML = '';
        if (root) folderTree.appendChild(createFolderNode(root, movingFolderIds));
        else folderTree.innerHTML = '<div style="padding:10px;">没有文件夹</div>';
    }

    function createFolderNode(folder, movingIds) {
        const container = document.createElement('div');
        const itemDiv = document.createElement('div');
        itemDiv.className = 'folder-item';
        const isSelf = movingIds.has(folder.id);
        const displayName = getDisplayName(folder.name); 

        if (isSelf) {
            itemDiv.style.color = '#999';
            itemDiv.style.cursor = 'not-allowed';
            itemDiv.innerHTML = `<i class="fas fa-folder" style="margin-right:5px;"></i> ${escapeHtml(displayName)} (当前)`;
        } else {
            itemDiv.innerHTML = `<i class="fas fa-folder" style="margin-right:5px;"></i> ${escapeHtml(displayName)}`;
            itemDiv.onclick = () => {
                document.querySelectorAll('.folder-item').forEach(el => el.classList.remove('selected'));
                itemDiv.classList.add('selected');
                selectedMoveTargetId = folder.encrypted_id;
                confirmMoveBtn.disabled = false;
            };
        }
        container.appendChild(itemDiv);
        if (folder.children && folder.children.length > 0) {
            const childrenContainer = document.createElement('div');
            childrenContainer.style.paddingLeft = '20px';
            folder.children.forEach(child => {
                const childNode = createFolderNode(child, movingIds);
                if(isSelf) {
                    const childItemDiv = childNode.querySelector('.folder-item');
                    if(childItemDiv) {
                        childItemDiv.style.color = '#999';
                        childItemDiv.style.cursor = 'not-allowed';
                        childItemDiv.onclick = null;
                    }
                }
                childrenContainer.appendChild(childNode);
            });
            container.appendChild(childrenContainer);
        }
        return container;
    }

    // =================================================================================
    // [重构] 智能移动处理器 (修复：跳过时不删除源文件夹)
    // =================================================================================
    const SmartMover = {
        globalChoice: null,
        
        async start(selectedItems, targetFolderId, itemsData, loadFolderCallback) {
            this.globalChoice = null;
            
            // 1. 构建移动队列
            const queue = [];
            selectedItems.forEach(idStr => {
                const [type, realId] = parseItemId(idStr);
                const item = itemsData.find(i => getItemId(i) === idStr);
                if (item) {
                    queue.push({ 
                        type, 
                        id: realId, // 原始 ID (用于移动操作)
                        encryptedId: item.encrypted_id || null, // 加密 ID (用于读取内容)
                        name: item.name 
                    });
                }
            });

            const total = queue.length;
            let processed = 0;
            let hasError = false;

            TaskManager.show(`准备移动 ${total} 个项目...`, 'fas fa-arrows-alt');

            try {
                for (const item of queue) {
                    processed++;
                    TaskManager.show(`正在移动 [${processed}/${total}]: ${item.name}`);
                    // 传入 encryptedId 以便在合并时能读取源文件夹内容
                    await this.recursiveMove(item.type, item.id, item.encryptedId, item.name, targetFolderId);
                }
                TaskManager.success('移动操作完成');
            } catch (e) {
                hasError = true;
                if (e.message === 'USER_CANCEL') {
                    TaskManager.show('用户取消操作', 'fas fa-ban');
                    setTimeout(() => TaskManager.hide(), 1500);
                } else {
                    console.error(e);
                    TaskManager.error(`移动中断: ${e.message}`);
                    alert(`移动过程中出错: ${e.message}`);
                }
            } finally {
                // 清理与刷新
                const moveModal = document.getElementById('moveModal');
                const confirmBtn = document.getElementById('confirmMoveBtn');
                
                if(moveModal) moveModal.style.display = 'none';
                if(confirmBtn) {
                    confirmBtn.textContent = '确定移动';
                    confirmBtn.disabled = false;
                }
                
                selectedItems.clear();
                // 无论成功失败，都刷新当前视图以显示最新状态
                loadFolderCallback(currentFolderId);
            }
        },

        // 核心递归函数
        async recursiveMove(type, id, encryptedId, name, targetFolderId) {
            let conflictMode = 'rename'; 
            let performAction = true;
            let isMerge = false;

            try {
                // A. 检查目标位置冲突
                
                // 获取目标文件夹内容 (targetFolderId 是加密ID)
                const targetRes = await axios.get(`/api/folder/${targetFolderId}?t=${Date.now()}`);
                const targetContents = targetRes.data.contents;
                
                const existingFile = targetContents.files.find(f => f.fileName === name);
                const existingFolder = targetContents.folders.find(f => f.name === name);
                
                const hasConflict = (type === 'file' && existingFile) || (type === 'folder' && existingFolder);

                if (hasConflict) {
                    let userChoice = this.globalChoice;

                    if (!userChoice) {
                        // 仅当两个都是文件夹时，才显示“合并”选项
                        const isFolderMergeContext = (type === 'folder' && existingFolder);
                        const msg = `目标位置已存在同名${type === 'folder' ? '文件夹' : '文件'}: "${name}"。`;
                        
                        // 弹出冲突对话框
                        const result = await showConflictModal(msg, isFolderMergeContext);
                        userChoice = result.choice;
                        
                        if (result.applyToAll) {
                            this.globalChoice = userChoice;
                        }
                    }

                    if (userChoice === 'cancel') throw new Error('USER_CANCEL');
                    if (userChoice === 'skip') performAction = false;
                    if (userChoice === 'overwrite') conflictMode = 'overwrite';
                    if (userChoice === 'rename') conflictMode = 'rename';
                    if (userChoice === 'merge') isMerge = true;
                }

            } catch (e) {
                if (e.message === 'USER_CANCEL') throw e;
                console.warn(`检查冲突失败 (${name})，尝试默认移动`, e);
            }

            if (!performAction) return;

            // B. 执行动作
            if (isMerge && type === 'folder') {
                // === 分支 1: 前端递归合并 ===
                TaskManager.show(`正在合并文件夹: ${name}...`, 'fas fa-code-branch');
                
                // 1. 获取源文件夹内容 (必须使用加密ID !)
                if (!encryptedId) throw new Error(`无法读取源文件夹 ${name} 的内容 (缺少ID)`);
                
                const sourceRes = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
                const sourceContents = sourceRes.data.contents;

                // 2. 找到目标子文件夹的加密 ID (作为下一级的 targetFolderId)
                const targetRes = await axios.get(`/api/folder/${targetFolderId}?t=${Date.now()}`);
                const targetSubFolder = targetRes.data.contents.folders.find(f => f.name === name);
                
                if (!targetSubFolder) throw new Error(`同步错误: 目标文件夹 ${name} 突然消失`);
                const nextTargetId = targetSubFolder.encrypted_id;

                // 3. 递归移动源文件夹内的所有文件
                for (const file of sourceContents.files) {
                    await this.recursiveMove('file', file.message_id, null, file.fileName, nextTargetId);
                }

                // 4. 递归移动源文件夹内的所有子文件夹
                for (const folder of sourceContents.folders) {
                    await this.recursiveMove('folder', folder.id, folder.encrypted_id, folder.name, nextTargetId);
                }

                // 5. [核心修复] 合并完成后，必须检查源文件夹是否为空
                try {
                    const checkRes = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
                    const leftovers = checkRes.data.contents;
                    
                    if (leftovers.files.length === 0 && leftovers.folders.length === 0) {
                        // 只有确认由空，才执行删除 (使用原始 id)
                        await axios.post('/api/delete', { files: [], folders: [id], permanent: false });
                    } else {
                        // 如果不为空，说明有项目被跳过，保留文件夹
                        console.log(`[SmartMover] 源文件夹 "${name}" 非空，已保留。`);
                    }
                } catch (delErr) {
                    console.warn('合并后清理源文件夹失败:', delErr);
                }

            } else {
                // === 分支 2: 标准移动 (调用后端) ===
                await axios.post('/api/move', { 
                    files: type === 'file' ? [id] : [], 
                    folders: type === 'folder' ? [id] : [], 
                    targetFolderId: targetFolderId, 
                    conflictMode: conflictMode 
                });
            }
        }
    };

    // [修改] 绑定新的移动按钮事件
    if(confirmMoveBtn) confirmMoveBtn.addEventListener('click', async () => {
        if (!selectedMoveTargetId) return;
        
        confirmMoveBtn.disabled = true;
        confirmMoveBtn.textContent = '处理中...';
        
        // 启动智能移动
        await SmartMover.start(selectedItems, selectedMoveTargetId, items, loadFolder);
    });


    // 上传功能
    async function getFolderContentsForUpload(encryptedId) {
        try {
            const res = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
            return res.data.contents;
        } catch (e) { return { folders: [], files: [] }; }
    }

    async function ensureRemotePath(pathStr, rootId) {
        if (!pathStr || pathStr === '' || pathStr === '.') return rootId;
        const parts = pathStr.split('/').filter(p => p.trim() !== '');
        let currentId = rootId;
        for (const part of parts) {
            const contents = await getFolderContentsForUpload(currentId);
            const existingFolder = contents.folders.find(f => f.name === part);
            if (existingFolder) {
                currentId = existingFolder.encrypted_id;
                TaskManager.show(`进入目录: ${part}`, 'fas fa-folder-open');
            } else {
                TaskManager.show(`创建目录: ${part}`, 'fas fa-folder-plus');
                try {
                    // 注意：这里的 parentId 需要是加密 ID
                    await axios.post('/api/folder/create', { name: part, parentId: currentId });
                    
                    // 需要重新查询以获取新创建文件夹的加密 ID
                    const updatedContents = await getFolderContentsForUpload(currentId);
                    const newFolder = updatedContents.folders.find(f => f.name === part);
                    
                    if (newFolder) currentId = newFolder.encrypted_id;
                    else throw new Error(`无法获取新创建目录 ID: ${part}`);
                } catch (e) { throw e; }
            }
        }
        return currentId;
    }

    // --- 修复：修复拖拽上传无法同时上传多个文件的问题 ---
    async function scanDataTransferItems(items) {
        async function scanEntry(entry, path = '') {
            if (entry.isFile) {
                return new Promise((resolve) => {
                    entry.file((file) => {
                        resolve([{
                            file: file,
                            path: path
                        }]);
                    });
                });
            } else if (entry.isDirectory) {
                const dirReader = entry.createReader();
                const currentPath = path ? `${path}/${entry.name}` : entry.name;
                
                // 递归读取目录内容
                const readAllEntries = async () => {
                    return new Promise((resolve, reject) => {
                        let entries = [];
                        const read = () => {
                            dirReader.readEntries(results => {
                                if (!results.length) {
                                    resolve(entries);
                                } else {
                                    entries = entries.concat(results);
                                    read();
                                }
                            }, reject);
                        };
                        read();
                    });
                };

                let allEntries = [];
                try {
                    allEntries = await readAllEntries();
                } catch (e) {
                    /* 忽略读取错误 */
                }

                let files = [];
                for (const subEntry of allEntries) {
                    const subFiles = await scanEntry(subEntry, currentPath);
                    files = files.concat(subFiles);
                }
                return files;
            }
            return [];
        }

        // 1. 同步提取所有 Entry 对象，防止 DataTransferItem 在第一个 await 后失效
        const entries = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : (item.getAsEntry ? item.getAsEntry() : null);
                if (entry) {
                    entries.push(entry);
                }
            }
        }

        // 2. 异步处理提取出的 Entry 数组
        let files = [];
        for (const entry of entries) {
            const entryFiles = await scanEntry(entry, '');
            files = files.concat(entryFiles);
        }
        
        return files;
    }
    // ----------------------------------------------------

    async function executeUpload(inputItems, targetEncryptedId) {
        if (!inputItems || inputItems.length === 0) return alert('请选择至少一个文件');
        const rootId = targetEncryptedId || currentFolderId;
        let queue = [];
        if (inputItems instanceof FileList) {
            for(let i=0; i<inputItems.length; i++) queue.push({ file: inputItems[i], path: '' });
        } else if (Array.isArray(inputItems)) {
            queue = inputItems;
        }
        if (queue.length === 0) return;

        // 目标目录被加密且未解锁时，先提示而不是逐个文件失败
        if (!rootId) { alert('请先选择目标目录'); return; }

        if(uploadModal) {
            // 关闭上传窗口，使用右下角任务栏显示进度
            uploadModal.style.display = 'none';
        }
        
        if(document.getElementById('uploadForm')) document.getElementById('uploadForm').style.display = 'block';
        if(progressArea) progressArea.style.display = 'none';
        
        TaskManager.show('准备上传...', 'fas fa-cloud-upload-alt');

        // 重置冲突解决状态
        conflictResolutionState.applyToAll = false;
        conflictResolutionState.choice = null;

        const totalBytes = queue.reduce((acc, item) => acc + item.file.size, 0);
        let loadedBytesGlobal = 0;
        let successCount = 0;
        let failCount = 0;
        const failedFiles = [];
        const recordFailure = (name, reason) => {
            failCount++;
            failedFiles.push(`${name}${reason ? '（' + reason + '）' : ''}`);
        };
        const pathCache = {}; pathCache[''] = rootId;

        for (let i = 0; i < queue.length; i++) {
            const item = queue[i];
            const file = item.file;
            const relPath = item.path || '';
            let targetFolderId = rootId;
            const statusMsg = `[${i + 1}/${queue.length}] 上传: ${file.name}`;
            if(uploadStatusText) uploadStatusText.textContent = statusMsg;
            TaskManager.show(statusMsg, 'fas fa-file-upload');

            try {
                if (pathCache[relPath]) targetFolderId = pathCache[relPath];
                else { targetFolderId = await ensureRemotePath(relPath, rootId); pathCache[relPath] = targetFolderId; }

                // 新逻辑：先验重
                let conflictMode = 'rename'; 
                let shouldUpload = true;

                try {
                    // 发起后端检查
                    const checkRes = await axios.post('/api/file/check', {
                        folderId: targetFolderId, 
                        fileName: file.name
                    });
                    
                    if (checkRes.data.exists) {
                         // 如果存在，处理冲突逻辑
                         if (conflictResolutionState.applyToAll && conflictResolutionState.choice) {
                            conflictMode = conflictResolutionState.choice;
                        } else {
                            const result = await showConflictModal(`目标位置已存在文件: "${file.name}"`);
                            conflictMode = result.choice;
                            if (result.applyToAll) {
                                conflictResolutionState.applyToAll = true;
                                conflictResolutionState.choice = conflictMode;
                            }
                        }
                        
                        if (conflictMode === 'cancel') {
                            for (let k = i; k < queue.length; k++) recordFailure(queue[k].file.name, '已取消');
                            break;
                        }
                        if (conflictMode === 'skip') shouldUpload = false;
                    }
                } catch (checkErr) {
                    console.warn('验重请求失败，将尝试直接重命名上传:', checkErr);
                    // 如果验重接口挂了，默认继续上传（后端默认是 rename）
                }

                if (shouldUpload) {
                    const formData = new FormData();
                    formData.append('files', file, file.name);

                    let currentFileLoaded = 0;
                    const uploadRes = await axios.post(`/upload?folderId=${targetFolderId || ''}&conflictMode=${conflictMode}`, formData, {
                        headers: { 'Content-Type': 'multipart/form-data' },
                        onUploadProgress: (p) => {
                            const diff = p.loaded - currentFileLoaded;
                            currentFileLoaded = p.loaded;
                            loadedBytesGlobal += diff;
                            if (totalBytes > 0 && progressBar) {
                                const percent = Math.min(100, Math.round((loadedBytesGlobal * 100) / totalBytes));
                                // 仅更新悬浮窗进度
                                TaskManager.update(percent, statusMsg); 
                            }
                        }
                    });

                    // 后端会返回每个文件的实际结果，不能只看 HTTP 200
                    const results = uploadRes.data && Array.isArray(uploadRes.data.results) ? uploadRes.data.results : [];
                    if (uploadRes.data && uploadRes.data.success === false && results.length === 0) {
                        recordFailure(file.name, uploadRes.data.message || '上传失败');
                    } else if (results.length > 0) {
                        const mine = results.find(r => r.name === file.name) || results[0];
                        if (mine && mine.success) successCount++;
                        else recordFailure(file.name, mine && mine.error ? mine.error : '上传失败');
                    } else {
                        successCount++;
                    }
                } else {
                    // 跳过也视为已处理
                }
            } catch (error) {
                recordFailure(file.name, error.response?.data?.message || error.message || '网络错误');
            }
        }

        let resultMsg = `上传结束。\n成功: ${successCount}\n失败: ${failCount}`;
        if (failedFiles.length > 0) {
            resultMsg += `\n\n失败明细：\n` + failedFiles.slice(0, 10).join('\n');
            if (failedFiles.length > 10) resultMsg += `\n... 其余 ${failedFiles.length - 10} 项`;
        }
        if (failCount > 0) {
            alert(resultMsg);
            TaskManager.error ? TaskManager.error('部分文件上传失败') : TaskManager.show('部分文件上传失败');
        } else {
            TaskManager.success('所有文件上传完成');
        }

        setTimeout(() => {
            if(uploadForm) uploadForm.reset();
            if(uploadStatusText) uploadStatusText.textContent = '';
            loadFolder(currentFolderId);
            updateQuota();
        }, 1000);
    }

    // 绑定上传相关事件
    if(document.getElementById('showUploadModalBtn')) {
        document.getElementById('showUploadModalBtn').addEventListener('click', () => {
            if(uploadModal) uploadModal.style.display = 'block';
            if(document.getElementById('uploadForm')) document.getElementById('uploadForm').style.display = 'block';
            if(progressArea) progressArea.style.display = 'none';
            updateFolderSelectForUpload([]);
        });
    }
    
    if(document.getElementById('closeUploadModalBtn')) {
        document.getElementById('closeUploadModalBtn').addEventListener('click', () => {
            if(uploadModal) uploadModal.style.display = 'none';
        });
    }
    
    if(uploadForm) {
        uploadForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            let allItems = [];
            
            // 处理普通文件上传
            if (fileInput.files.length > 0) {
                allItems = allItems.concat(Array.from(fileInput.files).map(f => ({ file: f, path: '' })));
            }
            
            // 处理文件夹上传 (修复后)
            if (folderInput.files.length > 0) {
                allItems = allItems.concat(Array.from(folderInput.files).map(f => {
                    const parts = f.webkitRelativePath.split('/');
                    parts.pop(); 
                    return { 
                        file: f, 
                        path: parts.join('/') 
                    };
                }));
            }
            
            const targetId = folderSelect ? folderSelect.value : currentFolderId;
            await executeUpload(allItems, targetId || currentFolderId);
        });
    }

    // 拖拽逻辑
    let dragCounter = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragCounter++; if(dropZoneOverlay) dropZoneOverlay.style.display = 'flex'; });
    window.addEventListener('dragleave', (e) => { e.preventDefault(); dragCounter--; if (dragCounter === 0 && dropZoneOverlay) dropZoneOverlay.style.display = 'none'; });
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragCounter = 0;
        if(dropZoneOverlay) dropZoneOverlay.style.display = 'none';
        
        const items = e.dataTransfer.items;
        if (items && items.length > 0) {
            const files = await scanDataTransferItems(items);
            if (files.length > 0) await executeUpload(files, currentFolderId);
        } else if (e.dataTransfer.files.length > 0) {
            const list = Array.from(e.dataTransfer.files).map(f => ({ file: f, path: '' }));
            await executeUpload(list, currentFolderId);
        }
    });

    function updateViewModeUI() {
        if(!itemGrid || !itemListView) return;
        if (viewMode === 'grid') {
            itemGrid.style.display = 'grid';
            itemListView.style.display = 'none';
            if(viewSwitchBtn) viewSwitchBtn.innerHTML = '<i class="fas fa-list"></i>';
        } else {
            itemGrid.style.display = 'none';
            itemListView.style.display = 'block';
            if(viewSwitchBtn) viewSwitchBtn.innerHTML = '<i class="fas fa-th-large"></i>';
        }
    }

    // --- 修改密码相关逻辑 ---
    if (changePasswordBtn) {
        changePasswordBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (changePasswordModal) {
                changePasswordModal.style.display = 'block';
                if (oldPasswordInput) oldPasswordInput.value = '';
                if (newPasswordInput) newPasswordInput.value = '';
            }
        });
    }

    if (closeChangePasswordBtn) {
        closeChangePasswordBtn.addEventListener('click', () => {
            if (changePasswordModal) changePasswordModal.style.display = 'none';
        });
    }

    if (submitChangePasswordBtn) {
        submitChangePasswordBtn.addEventListener('click', async () => {
            const oldPwd = oldPasswordInput ? oldPasswordInput.value : '';
            const newPwd = newPasswordInput ? newPasswordInput.value : '';
            if (!oldPwd || !newPwd) return alert('请输入旧密码和新密码');

            submitChangePasswordBtn.disabled = true;
            submitChangePasswordBtn.textContent = '提交中...';

            try {
                const res = await axios.post('/api/user/change-password', {
                    oldPassword: oldPwd,
                    newPassword: newPwd
                });
                alert('密码修改成功');
                if (changePasswordModal) changePasswordModal.style.display = 'none';
            } catch (e) {
                alert('修改失败: ' + (e.response?.data?.message || e.message));
            } finally {
                submitChangePasswordBtn.disabled = false;
                submitChangePasswordBtn.textContent = '确认修改';
            }
        });
    }
    
    // --- 解锁文件夹相关逻辑 ---
    if (unlockForm) {
        unlockForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const pwd = unlockPasswordInput.value;
            if (!pendingUnlockFolderId) return;

            try {
                await axios.post('/api/folder/auth', {
                    folderId: pendingUnlockFolderId,
                    password: pwd
                });
                // 验证成功，关闭弹窗并重新加载文件夹
                if(unlockModal) unlockModal.style.display = 'none';
                loadFolder(pendingUnlockFolderId);
            } catch (err) {
                alert('解锁失败: ' + (err.response?.data?.message || '密码错误'));
                unlockPasswordInput.value = '';
            }
        });
    }

    // 关闭解锁弹窗（取消按钮）
const cancelUnlockBtn = document.getElementById('cancelUnlockBtn');
if (cancelUnlockBtn) {
  cancelUnlockBtn.addEventListener('click', () => {
    if (unlockModal) unlockModal.style.display = 'none';
    pendingUnlockFolderId = null;
    if (unlockPasswordInput) unlockPasswordInput.value = '';
  });
}

// 另外：按 ESC 键关闭解锁弹窗（可选，提升 UX）
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (unlockModal && unlockModal.style.display === 'block') {
      unlockModal.style.display = 'none';
      pendingUnlockFolderId = null;
      if (unlockPasswordInput) unlockPasswordInput.value = '';
    }
  }
});

    // --- 初始化调用 (放在最后) ---
    const initPath = window.location.pathname.split('/');
    if (initPath[1] === 'view' && initPath[2] && initPath[2] !== 'null') {
        currentFolderId = initPath[2];
    }
    
    updateViewModeUI();
    loadFolder(currentFolderId);
    updateQuota();
});
