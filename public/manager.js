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
    let folderLoadGeneration = 0;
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
    
    // 临时存储当前正在尝试解锁的文件夹 ID，以及取消解锁后应返回的父文件夹
    let pendingUnlockFolderId = null;
    let pendingUnlockParentFolderId = null;

    // Shift 范围选择：记录上一次点击的项目
    let lastClickedId = null;
    // 虚拟视图（收藏 / 最近 / 标签）；为 null 时表示普通目录视图
    let virtualView = null;
    let currentMountRootId = null;
    let currentUserIsAdmin = false;
    let currentUserPermissions = null;

    function hasUiPermission(permission) {
        return currentUserIsAdmin || currentUserPermissions?.[permission] === true;
    }

    function canCreateShare() {
        return hasUiPermission('share') && hasUiPermission('storageRead');
    }

    function setControlVisible(id, visible) {
        const element = document.getElementById(id);
        if (element) element.style.display = visible ? '' : 'none';
    }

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
    let taskCancelBtn = document.getElementById('taskCancelBtn');
    let activeCancelableOperation = null;
    // Keep the cancel control available even if an older cached manager.html is served.
    if (!taskCancelBtn && taskStatusBar) {
        taskCancelBtn = document.createElement('button');
        taskCancelBtn.id = 'taskCancelBtn';
        taskCancelBtn.className = 'task-cancel-btn';
        taskCancelBtn.type = 'button';
        taskCancelBtn.title = '取消当前任务';
        taskCancelBtn.setAttribute('aria-label', '取消当前任务');
        taskCancelBtn.hidden = true;
        const cancelIcon = document.createElement('i');
        cancelIcon.className = 'fas fa-times';
        cancelIcon.setAttribute('aria-hidden', 'true');
        const cancelLabel = document.createElement('span');
        cancelLabel.dataset.taskCancelLabel = '';
        cancelLabel.textContent = '取消';
        taskCancelBtn.append(cancelIcon, cancelLabel);
        taskStatusBar.appendChild(taskCancelBtn);
    }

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

    // 第二梯队功能 DOM（收藏 / 标签 / 版本 / 批量重命名 / 分享增强 / 账户）
    const starBtn = document.getElementById('starBtn');
    const tagsBtn = document.getElementById('tagsBtn');
    const versionsBtn = document.getElementById('versionsBtn');
    const batchRenameBtn = document.getElementById('batchRenameBtn');
    const shareMaxDownloadsInput = document.getElementById('shareMaxDownloadsInput');
    const shareQrContainer = document.getElementById('shareQrContainer');
    const accountBtn = document.getElementById('accountBtn');

    // --- 函数定义区 ---

    // 1. 任务管理器
    const TaskManager = {
        timer: null,
        setCancelable: (enabled, title = '取消当前任务') => {
            const visible = !!enabled;
            if(taskStatusBar) taskStatusBar.classList.toggle('cancelable', visible);
            if(taskCancelBtn) {
                taskCancelBtn.hidden = !visible;
                taskCancelBtn.disabled = !visible;
                // Inline display also wins when an old cached stylesheet still hides the button.
                taskCancelBtn.style.display = visible ? 'inline-flex' : 'none';
                taskCancelBtn.title = title;
                taskCancelBtn.setAttribute('aria-label', title);
                const label = taskCancelBtn.querySelector('[data-task-cancel-label]');
                if(label) label.textContent = '取消';
            }
        },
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
        cancelled: (text = '任务已取消') => {
            if (TaskManager.timer) clearTimeout(TaskManager.timer);
            if(taskText) taskText.textContent = text;
            if(taskIcon) { taskIcon.className = 'task-icon fas fa-ban'; taskIcon.style.color = '#ffc107'; }
            if(taskProgress) taskProgress.style.width = '0%';
            TaskManager.hide(2500);
        },
        hide: (delay = 0) => {
            // Keep the shared task bar visible until the active cancellable task settles.
            if (activeCancelableOperation) return;
            TaskManager.timer = setTimeout(() => {
                if(taskStatusBar) taskStatusBar.classList.remove('active');
                setTimeout(() => {
                    if(taskIcon) { taskIcon.style.color = ''; taskIcon.classList.remove('spinning'); }
                }, 300);
            }, delay);
        }
    };

    if (taskCancelBtn) {
        taskCancelBtn.addEventListener('click', () => {
            const operation = activeCancelableOperation;
            if (!operation || operation.cancelled) return;

            operation.cancelled = true;
            if (operation.controller && !operation.controller.signal.aborted) {
                operation.controller.abort(operation.cancelError);
            }
            const worker = operation.zipStream && operation.zipStream._worker;
            if (worker && typeof worker.error === 'function' && !worker.isFinished) {
                worker.error(operation.cancelError);
                // JSZip 的 Worker 可能正处于暂停状态；恢复它以便立即传播取消错误。
                if (typeof worker.resume === 'function') worker.resume();
            }

            TaskManager.setCancelable(false);
            TaskManager.update(0, operation.cancelStatus || '正在取消当前任务...');
        });
    }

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

    // 仅在该操作需要且用户具备删除权限时，显示覆盖或文件夹合并选项。
    function showConflictModal(message, isFolder = false, {
        requireDeleteForOverwrite = false,
        requireDeleteForMerge = false,
        signal = null
    } = {}) {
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

            if (btnOverwrite) {
                const canOverwrite = !requireDeleteForOverwrite || hasUiPermission('delete');
                btnOverwrite.style.display = canOverwrite ? 'flex' : 'none';
            }

            // 合并会在最后删除已清空的源目录，因此也需要删除权限。
            if (conflictMergeBtn) {
                const canMerge = isFolder && (!requireDeleteForMerge || hasUiPermission('delete'));
                conflictMergeBtn.style.display = canMerge ? 'block' : 'none';
            }

            let onSignalAbort = null;
            const cleanup = () => {
                if(modal) modal.style.display = 'none';
                if(btnRename) btnRename.onclick = null;
                if(btnOverwrite) btnOverwrite.onclick = null;
                if(btnSkip) btnSkip.onclick = null;
                if(btnCancel) btnCancel.onclick = null;
                if(conflictMergeBtn) conflictMergeBtn.onclick = null;
                if (signal && onSignalAbort) signal.removeEventListener('abort', onSignalAbort);
            };

            const handleChoice = (choice) => {
                const applyToAll = applyCheck ? applyCheck.checked : false;
                cleanup();
                resolve({ choice, applyToAll });
            };

            onSignalAbort = () => {
                cleanup();
                resolve({ choice: 'cancel', applyToAll: false, cancelled: true });
            };
            if (signal) {
                if (signal.aborted) {
                    onSignalAbort();
                    return;
                }
                signal.addEventListener('abort', onSignalAbort, { once: true });
            }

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
        const hasVisibleAction = [...contextMenu.querySelectorAll('.menu-item')]
            .some(item => item.style.display !== 'none');
        if (!hasVisibleAction) {
            contextMenu.style.display = 'none';
            return;
        }
        const margin = 10;
        // 先显示菜单再读取实际尺寸；操作项数量和权限会改变菜单高度，不能用固定预估值定位。
        contextMenu.style.left = `${Math.max(margin, Number(x) || 0)}px`;
        contextMenu.style.top = `${Math.max(margin, Number(y) || 0)}px`;
        contextMenu.style.display = 'flex';
        const rect = contextMenu.getBoundingClientRect();
        const menuWidth = rect.width || contextMenu.offsetWidth;
        const menuHeight = rect.height || contextMenu.offsetHeight;
        const maxX = Math.max(margin, window.innerWidth - menuWidth - margin);
        const maxY = Math.max(margin, window.innerHeight - menuHeight - margin);
        const left = Math.min(Math.max(Number(x) || 0, margin), maxX);
        const top = Math.min(Math.max(Number(y) || 0, margin), maxY);
        contextMenu.style.left = `${left}px`;
        contextMenu.style.top = `${top}px`;
        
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
        let selectedItem = null;
        if (isSingle) {
            const idStr = Array.from(selectedItems)[0];
            [firstType] = parseItemId(idStr);
            selectedItem = items.find(item => getItemId(item) === idStr) || null;
        }
        const isMountedRoot = !!(isSingle && firstType === 'folder' && selectedItem?.mount_source_id);
        const canRead = hasUiPermission('storageRead');
        const canWrite = hasUiPermission('write');
        const canDelete = hasUiPermission('delete');
        const canRename = hasUiPermission('rename');
        const canMove = hasUiPermission('move');
        const canShare = canCreateShare();
        const setMenuDisplay = (id, show) => {
            const button = document.getElementById(id);
            if (button) button.style.display = show ? 'flex' : 'none';
        };

        const globalActions = document.querySelectorAll('.global-action');
        const itemActions = document.querySelectorAll('.item-action');
        const trashItemActions = document.querySelectorAll('.trash-item-action');
        const trashGlobalActions = document.querySelectorAll('.trash-global-action');

        // ==========================================
        // 1. 回收站模式逻辑
        // ==========================================
        if (isTrashMode) {
            globalActions.forEach(el => el.style.display = 'none');
            itemActions.forEach(el => el.style.display = 'none');

            if (hasSelection) {
                trashItemActions.forEach(el => el.style.display = 'none');
                trashGlobalActions.forEach(el => el.style.display = 'none');
                setMenuDisplay('ctxRestoreBtn', hasUiPermission('write'));
                setMenuDisplay('ctxDeleteForeverBtn', canDelete);
            } else {
                trashItemActions.forEach(el => el.style.display = 'none');
                trashGlobalActions.forEach(el => {
                    const allowed = el.id === 'ctxExitTrashBtn' || canDelete;
                    el.style.display = allowed ? 'flex' : 'none';
                });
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
        // 2. 正常目录模式；挂载别名下仍允许完整读写远端内容
        // ==========================================
        trashItemActions.forEach(el => el.style.display = 'none');
        trashGlobalActions.forEach(el => el.style.display = 'none');

        // ==========================================
        // 3. 正常文件模式逻辑
        // ==========================================
        if (hasSelection) {
            globalActions.forEach(el => el.style.display = 'none');
            itemActions.forEach(el => el.style.display = 'none');

            setMenuDisplay('openBtn', canRead && isSingle && firstType === 'folder');
            setMenuDisplay('previewBtn', canRead && isSingle && firstType === 'file');
            setMenuDisplay('editBtn', canRead && canWrite && isSingle && firstType === 'file');
            setMenuDisplay('downloadBtn', canRead);
            setMenuDisplay('renameBtn', canRename && isSingle && !isMountedRoot);
            setMenuDisplay('shareBtn', canShare && isSingle);
            setMenuDisplay('moveBtn', canMove && !isMountedRoot);
            // Password protection is local access metadata, so it also applies to mount roots and their folders.
            setMenuDisplay('lockBtn', canWrite && isSingle && firstType === 'folder');
            setMenuDisplay('batchRenameBtn', canRename && !isSingle);
            setMenuDisplay('starBtn', canRead && canWrite);
            setMenuDisplay('tagsBtn', canRead && canWrite && isSingle && firstType === 'file');
            setMenuDisplay('versionsBtn', canRead && isSingle && firstType === 'file');
            setMenuDisplay('deleteBtn', canDelete && !isMountedRoot);

            const separators = document.querySelectorAll('#contextMenu .item-action.menu-separator');
            if (separators[0]) {
                separators[0].style.display = canRead && (canShare || canMove || canRename) ? 'block' : 'none';
            }
            if (separators[1]) {
                separators[1].style.display = canDelete && (canRead || canWrite || canMove || canRename || canShare) ? 'block' : 'none';
            }

            const starEl = document.getElementById('starBtn');
            if (starEl) {
                const firstItem = items.find(i => getItemId(i) === Array.from(selectedItems)[0]);
                starEl.innerHTML = firstItem && firstItem.starred
                    ? '<i class="fas fa-star" style="color:#f5b301;"></i> 取消收藏'
                    : '<i class="fas fa-star"></i> 收藏';
            }

            const delBtn = document.getElementById('deleteBtn');
            if (delBtn) delBtn.innerHTML = '<i class="fas fa-trash-alt"></i> 删除';
        } else {
            // 虚拟视图与回收站没有可操作的当前目录；空白处仅为具备 write 权限的用户开放创建入口。
            const canCreate = canWrite && !virtualView && !isTrashMode;
            globalActions.forEach(el => el.style.display = canCreate ? 'flex' : 'none');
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

    function updatePermissionAwareControls() {
        const canRead = hasUiPermission('storageRead');
        const canWrite = hasUiPermission('write');
        setControlVisible('shareMgrBtn', canRead);
        setControlVisible('trashBtn', canRead);
        setControlVisible('showUploadModalBtn', canWrite && !virtualView && !isTrashMode);
        setControlVisible('starredViewBtn', canRead);
        setControlVisible('recentViewBtn', canRead);
        setControlVisible('tagsViewBtn', canRead);
        setControlVisible('restoreBtn', hasUiPermission('write'));
        setControlVisible('deleteForeverBtn', hasUiPermission('delete'));
        setControlVisible('emptyTrashBtn', hasUiPermission('delete'));
        setControlVisible('adminBtn', currentUserIsAdmin || hasUiPermission('storageManage'));

        const searchBox = document.querySelector('.search-box');
        if (searchBox) searchBox.style.display = canRead ? '' : 'none';
        updateViewButtons();
        updateContextMenuState(selectedItems.size > 0);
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
            // 加载失败时的回退图标通过 data-* 属性 + 全局事件捕获处理（不使用内联 onerror）
            const fallbackAttrs = `data-thumb-fallback data-icon-class="${escapeHtml(iconClass)}" data-icon-color="${escapeHtml(iconColor)}"`;
            const thumbStyle = 'width:100%; height:100%; object-fit: cover; border-radius: 4px;';
            if (item.mimetype.startsWith('image/')) {
                iconContent = `<img src="${thumbUrl}" loading="lazy" alt="${escapeHtml(item.name)}" style="${thumbStyle}" ${fallbackAttrs}>`;
            } else if (item.mimetype.startsWith('video/')) {
                iconContent = `<video src="${thumbUrl}#t=0.1" preload="metadata" muted style="${thumbStyle}" ${fallbackAttrs} data-thumb-video></video>`;
            }
        }

        const tags = item.tags ? String(item.tags).split(',').filter(Boolean) : [];
        const tagsHtml = tags.length
            ? `<div class="tag-chips">${tags.map(t => `<span class="tag-chip">${escapeHtml(t)}</span>`).join('')}</div>`
            : '';

        div.innerHTML = `
            ${!isTrashMode && item.starred ? '<i class="fas fa-star star-badge" title="已收藏"></i>' : ''}
            <div class="item-icon">${iconContent}${item.is_locked ? '<i class="fas fa-lock lock-badge"></i>' : ''}</div>
            <div class="item-info"><h5 title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h5>${tagsHtml}</div>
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

        const tags = item.tags ? String(item.tags).split(',').filter(Boolean) : [];
        const tagsHtml = tags.length
            ? `<div class="tag-chips">${tags.map(t => `<span class="tag-chip">${escapeHtml(t)}</span>`).join('')}</div>`
            : '';

        tr.innerHTML = `
            <td><div class="list-icon"><i class="${iconClass}" style="color: ${item.type === 'folder' ? '#fbc02d' : '#555'}"></i></div></td>
            <td>
                <div class="list-name-wrap">
                    ${!isTrashMode && item.starred ? '<i class="fas fa-star star-badge" title="已收藏"></i>' : ''}
                    <div class="list-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
                </div>
                ${tagsHtml}
            </td>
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
            const res = await axios.get('/api/storage/usage');
            const { max, used } = res.data;
            if (quotaUsedEl) quotaUsedEl.textContent = formatSize(used);
            if (quotaMaxEl) quotaMaxEl.textContent = max == null ? '未配置' : max == 0 ? '无限' : formatSize(max);
            if (quotaBar) {
                if (max > 0) {
                    const percent = Math.min(100, (used / max) * 100);
                    quotaBar.style.width = percent + '%';
                } else {
                    quotaBar.style.width = '0%';
                }
            }
        } catch (e) {
            if (quotaUsedEl) quotaUsedEl.textContent = '—';
            if (quotaMaxEl) quotaMaxEl.textContent = '—';
            if (quotaBar) quotaBar.style.width = '0%';
            console.error('更新存储用量失败:', e);
        }
    }

    function updateFolderSelectForUpload(folders) {
        if(!folderSelect) return;
        // 传入数组时只列出这些子目录（传空数组表示只保留“当前文件夹”）；
        // 未传参数时退回到当前列表里的文件夹
        const list = Array.isArray(folders) ? folders : items;
        folderSelect.innerHTML = `<option value="${currentFolderId}">当前文件夹</option>`;
        list.forEach(item => {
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

    function applyFolderResponse(encryptedId, data, { pushHistory = true, clearSearch = false } = {}) {
        items = [...data.contents.folders, ...data.contents.files];
        currentPath = data.path;
        currentMountRootId = data.mount?.rootFolderId || null;
        renderBreadcrumb();
        applySort();
        updateFolderSelectForUpload(data.contents.folders);
        const newUrl = `/view/${encryptedId}`;
        if (pushHistory && window.location.pathname !== newUrl) {
            window.history.pushState({ id: encryptedId }, '', newUrl);
        }
        currentFolderId = encryptedId;
        if (clearSearch && searchInput) searchInput.value = '';
    }

    async function refreshFolderAfterBackgroundSync(encryptedId, generation) {
        let pollDelay = 500;
        for (let attempt = 0; attempt < 120; attempt++) {
            await new Promise(resolve => setTimeout(resolve, pollDelay));
            if (generation !== folderLoadGeneration || currentFolderId !== encryptedId || isTrashMode || virtualView) return;
            try {
                const response = await axios.get(`/api/folder/${encryptedId}?localOnly=1&t=${Date.now()}`);
                if (generation !== folderLoadGeneration || currentFolderId !== encryptedId || isTrashMode || virtualView) return;
                const data = response.data;
                if (data.sync?.pending) {
                    pollDelay = Math.min(1500, pollDelay + 250);
                    continue;
                }
                if (data.sync?.failed) {
                    console.warn('WebDAV 后台同步失败，当前继续显示本地镜像');
                    return;
                }
                applyFolderResponse(encryptedId, data, { pushHistory: false });
                return;
            } catch (error) {
                console.warn('读取 WebDAV 后台同步结果失败:', error);
                return;
            }
        }
    }

    async function loadFolder(encryptedId, { pushHistory = true } = {}) {
        if (!encryptedId && !isTrashMode) return;
        const previousFolderId = currentFolderId;
        const generation = ++folderLoadGeneration;
        isTrashMode = false;
        virtualView = null;
        currentMountRootId = null;
        lastClickedId = null;
        updateViewButtons();
        if(trashBanner) trashBanner.style.display = 'none';
        selectedItems.clear();
        updateContextMenuState(false);
        try {
            const res = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}&backgroundSync=1`);
            if (generation !== folderLoadGeneration) return;
            const data = res.data;
            applyFolderResponse(encryptedId, data, { pushHistory, clearSearch: true });
            if (data.sync?.pending) {
                void refreshFolderAfterBackgroundSync(encryptedId, generation);
            }
        } catch (error) {
            if (generation !== folderLoadGeneration) return;
            // --- 核心修复：捕获 403 锁定错误 ---
            if (error.response && error.response.status === 403 && error.response.data.error === 'LOCKED') {
                pendingUnlockFolderId = encryptedId;
                pendingUnlockParentFolderId = previousFolderId !== encryptedId ? previousFolderId : null;
                // 锁定目录本身已是用户选择的目标；先更新地址和当前目录，避免解锁期间仍停留在父目录。
                const lockedFolderUrl = `/view/${encryptedId}`;
                if (window.location.pathname !== lockedFolderUrl) {
                    window.history.pushState({ id: encryptedId }, '', lockedFolderUrl);
                }
                currentFolderId = encryptedId;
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
        if (!hasUiPermission('storageRead')) {
            alert('当前账号没有存储源读取权限');
            return;
        }
        folderLoadGeneration++;
        isTrashMode = true;
        virtualView = null;
        currentMountRootId = null;
        lastClickedId = null;
        updateViewButtons();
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

    // 让 DOM 上的选中样式与 selectedItems 保持一致
    function syncSelectionClasses() {
        document.querySelectorAll('.grid-item[data-id], .list-row[data-id]').forEach(node => {
            node.classList.toggle('selected', selectedItems.has(node.dataset.id));
        });
    }

    function handleItemClick(e, item, el) {
        const id = getItemId(item);

        // Shift + 点击：选中上一次点击到本次点击之间的连续范围
        if (e.shiftKey && lastClickedId && !isTrashMode) {
            const order = items.map(getItemId);
            const from = order.indexOf(lastClickedId);
            const to = order.indexOf(id);
            if (from !== -1 && to !== -1) {
                if (!e.ctrlKey && !isMultiSelectMode) selectedItems.clear();
                for (let k = Math.min(from, to); k <= Math.max(from, to); k++) selectedItems.add(order[k]);
                syncSelectionClasses();
                lastClickedId = id;
                updateContextMenuState(true);
                return;
            }
        }

        if (e.ctrlKey || isMultiSelectMode) {
            if (selectedItems.has(id)) { selectedItems.delete(id); el.classList.remove('selected'); } 
            else { selectedItems.add(id); el.classList.add('selected'); }
        } else {
            document.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
            selectedItems.clear(); selectedItems.add(id); el.classList.add('selected');
        }
        lastClickedId = id;
        updateContextMenuState(true);
    }

    function handleItemDblClick(item) {
        if(isTrashMode) return;
        if (item.type === 'folder') { loadFolder(item.encrypted_id); }
        else {
            const ext = item.name ? item.name.split('.').pop().toLowerCase() : '';
            if (['txt', 'md', 'js', 'html', 'css', 'json', 'xml', 'py', 'java', 'c', 'cpp', 'h', 'log', 'ini', 'conf'].includes(ext)) {
                TaskManager.show('正在打开编辑器...', 'fas fa-edit');
                setTimeout(() => TaskManager.success('已打开'), 2000);
                window.open(`/editor.html?id=${item.message_id}&name=${encodeURIComponent(item.name)}`, '_blank');
            } else {
                TaskManager.show('正在请求下载...', 'fas fa-download');
                setTimeout(() => TaskManager.success('下载已开始'), 2000);
                // 普通目录和虚拟视图（收藏 / 最近 / 标签）都走同一套下载逻辑，
                // 后端在下载响应里记录“最近访问”
                downloadSingleFile(item);
                scheduleVirtualViewRefresh();
            }
        }
    }

    // 在收藏 / 最近 / 标签视图里打开文件后，列表顺序和时间会变：
    // 等后端写完 last_opened_at 再刷新一次（普通目录视图无需处理）
    function scheduleVirtualViewRefresh(delay = 1200) {
        if (!virtualView) return;
        const { kind, tag } = virtualView;
        setTimeout(() => {
            if (virtualView && virtualView.kind === kind && (!tag || virtualView.tag === tag)) {
                loadVirtualView(kind, tag);
            }
        }, delay);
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
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限，无法还原项目');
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

                const result = await showConflictModal(msg, false, { requireDeleteForOverwrite: true });
                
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
        if (!hasUiPermission('delete')) return alert('当前账号没有删除权限');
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
            alert('永久删除失败: ' + errorMessage(error));
        }
    }

    // 3. 公共函数：执行清空回收站
    async function executeEmptyTrash() {
        if (!hasUiPermission('delete')) return alert('当前账号没有删除权限');
        if (!confirm('确定要清空回收站吗？此操作无法撤销。')) return;
        try {
            TaskManager.show('正在清空回收站...');
            await axios.post('/api/trash/empty');
            TaskManager.success('回收站已清空');
            loadTrash();
            updateQuota();
        } catch(e) { 
            TaskManager.error('清空失败'); 
            alert('清空失败: ' + errorMessage(e));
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
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限');
        const name = prompt('请输入新文件夹名称:');
        if (name && name.trim()) {
            try {
                await axios.post('/api/folder/create', { name: name.trim(), parentId: currentFolderId });
                reloadCurrentView();
            } catch (error) { alert('创建失败: ' + errorMessage(error)); }
        }
    });

    if (ctxCreateFileBtn) ctxCreateFileBtn.addEventListener('click', async () => {
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限');
        const filename = prompt('请输入文件名 (例如: note.txt):', 'new_file.txt');
        if (!filename || !filename.trim()) return;
        const emptyFile = new File([""], filename.trim(), { type: "text/plain" });
        const fileObj = { file: emptyFile, path: '' };
        await executeUpload([fileObj], currentFolderId);
    });

    // 正常模式：移入回收站（按钮与 Delete 快捷键共用）
    async function executeSoftDelete() {
        if (!hasUiPermission('delete')) return alert('当前账号没有删除权限');
        if (selectedItems.size === 0) return;
        if (!confirm(`确定要删除选中的 ${selectedItems.size} 个项目吗？\n\n若选择中包含全局挂载内容，远端对象会立即删除，并同步影响所有可见该挂载的用户；不能通过个人回收站恢复。`)) return;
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
            reloadCurrentView(); 
            updateQuota(); 
            TaskManager.success('删除成功');
        } catch (error) { 
            TaskManager.error('删除失败'); 
            alert('删除失败: ' + (error.response?.data?.message || error.message));
        }
    }
    if (deleteBtn) deleteBtn.addEventListener('click', executeSoftDelete);

    // 重命名（按钮与 F2 快捷键共用）
    async function startRename() {
        if (!hasUiPermission('rename')) return alert('当前账号没有重命名权限');
        if (selectedItems.size !== 1) return;
        const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr); const item = items.find(i => getItemId(i) === idStr);
        if (!item) return;
        const newName = prompt('重命名:', item.name);
        if (newName && newName !== item.name) {
            try { await axios.post('/api/rename', { type, id, name: newName }); reloadCurrentView(); } catch (error) { alert('重命名失败: ' + (error.response?.data?.message || error.message)); }
        }
    }
    if(renameBtn) renameBtn.addEventListener('click', startRename);

    if(downloadBtn) downloadBtn.addEventListener('click', async () => {
        if (activeCancelableOperation) return;
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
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
            downloadSingleFile(item);
            // 下载响应里会记录最近访问：停一会儿再刷新，避免读到写入前的旧数据
            scheduleVirtualViewRefresh();
            return;
        }

        const operation = {
            controller: new AbortController(),
            cancelled: false,
            cancelError: new Error('打包下载已取消'),
            zipStream: null
        };
        operation.kind = 'download';
        operation.cancelStatus = '正在取消打包下载...';
        activeCancelableOperation = operation;
        TaskManager.setCancelable(true, '取消下载');

        const isCancelled = () => operation.cancelled || operation.controller.signal.aborted;
        const throwIfCancelled = () => {
            if (isCancelled()) throw operation.cancelError;
        };

        try {
            TaskManager.show('正在扫描文件结构与体积...', 'fas fa-search');
            const filesToZip = []; 
            let totalEstimatedBytes = 0;

            // 递归遍历文件与文件夹，同时累加预估体积
            async function traverse(targetId, targetType, currentPath, targetName) {
                throwIfCancelled();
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
                        const res = await axios.get(`/api/folder/${targetId}?t=${Date.now()}`, {
                            signal: operation.controller.signal
                        });
                        throwIfCancelled();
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
                        if (isCancelled()) throw operation.cancelError;
                        console.error(`读取文件夹 [${targetName}] 失败:`, e);
                    }
                }
            }

            for (const itemObj of selectedList) {
                throwIfCancelled();
                let targetId = itemObj.id;
                if (itemObj.type === 'folder' && itemObj.item.encrypted_id) {
                    targetId = itemObj.item.encrypted_id;
                }
                await traverse(targetId, itemObj.type, '', itemObj.item.name || itemObj.item.fileName);
            }
            throwIfCancelled();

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

            throwIfCancelled();

            // 开始逐个下载文件流
            const zip = new JSZip();
            const total = filesToZip.length;

            for (let i = 0; i < total; i++) {
                throwIfCancelled();
                const fileInfo = filesToZip[i];
                const fileNameOnly = fileInfo.path.split('/').pop();
                TaskManager.show(`[${i + 1}/${total}] 准备下载: ${fileNameOnly}`, 'fas fa-download');

                try {
                    const response = await axios.get(`/download/proxy/${fileInfo.id}`, {
                        signal: operation.controller.signal,
                        responseType: 'blob',
                        timeout: 300000, // 【防线二：设置 5 分钟超时兜底，防止远端连接永远挂死】
                        onDownloadProgress: (progressEvent) => {
                            if (isCancelled()) return;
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
                    throwIfCancelled();
                    
                    zip.file(fileInfo.path, response.data);

                    // 【防线三：主动让渡主线程 50 毫秒，允许浏览器渲染 UI、排空 GC，防止标签页假死】
                    await new Promise(resolve => setTimeout(resolve, 50));
                    throwIfCancelled();

                } catch (e) {
                    if (isCancelled()) throw operation.cancelError;
                    console.error(`下载文件 ${fileInfo.path} 失败:`, e);
                    zip.file(fileInfo.path + ".error.txt", "下载失败: " + (e.message || '网络错误'));
                }
            }

            // 生成 ZIP 文件 (STORE 模式仅打包不压缩，极快且几乎不占 CPU)
            throwIfCancelled();
            TaskManager.show('正在组装压缩包(请勿关闭网页)...', 'fas fa-cog fa-spin');

            // 用 JSZip 的流式接口，使用户在组装阶段取消时也能终止后续生成并丢弃未完成内容。
            if (typeof zip.generateInternalStream !== 'function') {
                throw new Error('打包组件不支持可取消生成，请刷新页面后重试');
            }
            const zipStream = zip.generateInternalStream({
                type: 'blob',
                compression: 'STORE'
            });
            operation.zipStream = zipStream;
            const zipContent = await zipStream.accumulate((metadata) => {
                if (isCancelled()) return;
                TaskManager.update(metadata.percent.toFixed(0), `组装中 ${metadata.percent.toFixed(0)}%`);
            });
            operation.zipStream = null;
            throwIfCancelled();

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
            operation.hideDelay = 2000;

        } catch (error) {
            if (isCancelled()) {
                TaskManager.cancelled('打包下载已取消');
                operation.hideDelay = 2500;
                return;
            }
            console.error('打包过程发生异常:', error);
            TaskManager.error('打包失败: ' + error.message);
            operation.hideDelay = 3000;
            alert(`打包下载失败: ${error.message}`);
        } finally {
            operation.zipStream = null;
            TaskManager.setCancelable(false);
            if (activeCancelableOperation === operation) {
                activeCancelableOperation = null;
                TaskManager.hide(operation.hideDelay ?? 2000);
            }
        }
    });

    // --- [修复补全] 编辑按钮点击事件 ---
    if (editBtn) {
        editBtn.addEventListener('click', () => {
            if (!hasUiPermission('storageRead') || !hasUiPermission('write')) return alert('在线编辑需要存储源读取和写入权限');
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
         if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
         if (selectedItems.size !== 1) return;
         const idStr = Array.from(selectedItems)[0]; const [type, id] = parseItemId(idStr);
         if (type === 'folder') {
             const item = items.find(i => getItemId(i) === idStr);
             if(item) loadFolder(item.encrypted_id);
         }
    });
    
    if(previewBtn) previewBtn.addEventListener('click', () => {
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        if (selectedItems.size !== 1) return;
        const idStr = Array.from(selectedItems)[0];
        const [type] = parseItemId(idStr);
        const item = items.find(i => getItemId(i) === idStr);
        if (!item || type !== 'file') return;
        openPreview(item);
    });
    if(closePreviewBtn) closePreviewBtn.onclick = () => previewModal.style.display = 'none';
    
    if(lockBtn) lockBtn.addEventListener('click', async () => {
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限');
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
            reloadCurrentView(); 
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
        e.preventDefault();
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        const q = searchInput.value.trim(); if(!q) return reloadCurrentView();
        try {
            const res = await axios.get(`/api/search?q=${encodeURIComponent(q)}`);
            items = [...res.data.folders, ...res.data.files];
            renderItems(items);
            if(breadcrumb) breadcrumb.innerHTML = '<span><i class="fas fa-search"></i> 搜索结果</span><a href="#" data-action="reload" style="margin-left:10px;">退出搜索</a>';
        } catch(e) { alert('搜索失败: ' + errorMessage(e)); }
    });

    if(document.getElementById('logoutBtn')) document.getElementById('logoutBtn').addEventListener('click', () => {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = '/logout';
        form.hidden = true;
        document.body.appendChild(form);
        form.submit();
    });
    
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
            if (!canCreateShare()) return alert('创建分享需要存储源读取和分享权限');
            if (selectedItems.size !== 1) return alert('一次只能分享一个项目');
            shareModal.style.display = 'block';
            if(shareOptions) shareOptions.style.display = 'block';
            if(shareResult) shareResult.style.display = 'none';
            if(sharePasswordInput) sharePasswordInput.value = '';
            if(shareMaxDownloadsInput) shareMaxDownloadsInput.value = '';
            if(shareQrContainer) shareQrContainer.innerHTML = '';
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
        if (!canCreateShare()) return alert('创建分享需要存储源读取和分享权限');
        const itemStr = Array.from(selectedItems)[0];
        const [type, id] = parseItemId(itemStr); 
        const password = sharePasswordInput ? sharePasswordInput.value : '';
        const expiresIn = expiresInSelect ? expiresInSelect.value : '24h';
        const maxDownloadsRaw = shareMaxDownloadsInput ? shareMaxDownloadsInput.value.trim() : '';
        const maxDownloads = maxDownloadsRaw ? parseInt(maxDownloadsRaw, 10) : null;
        if (maxDownloadsRaw && (!Number.isInteger(maxDownloads) || maxDownloads < 1)) {
            return alert('下载次数上限必须是正整数');
        }
        
        let customExpiresAt = null;
        if (expiresIn === 'custom' && customExpiresInput) {
            const val = customExpiresInput.value;
            if (!val) return alert('请选择过期时间');
            customExpiresAt = new Date(val).getTime();
        }

        try {
            confirmShareBtn.disabled = true;
            confirmShareBtn.textContent = '生成中...';
            const res = await axios.post('/api/share/create', { itemId: id, itemType: type, expiresIn, password, customExpiresAt, maxDownloads });
            if (res.data.success) {
                if(shareOptions) shareOptions.style.display = 'none';
                if(shareResult) shareResult.style.display = 'block';
                const fullLink = window.location.origin + res.data.link;
                if(shareLinkContainer) shareLinkContainer.textContent = fullLink;
                if(copyLinkBtn) copyLinkBtn.dataset.link = fullLink;
                if(shareQrContainer) shareQrContainer.innerHTML = renderQrSvg(fullLink);
            } else { alert('生成失败: ' + res.data.message); }
        } catch (e) { alert('请求失败: ' + errorMessage(e)); }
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
            if (!hasUiPermission('move')) return alert('当前账号没有移动权限');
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
            let folders = res.data || [];
            renderFolderTree(folders);
        } catch (e) {
            if(folderTree) folderTree.innerHTML = `<div style="color:red;padding:10px;">加载失败: ${escapeHtml(e.message || '未知错误')}</div>`;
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
                    // 用服务端返回的 message（例如「不能跨存储源移动：…」），而不是 axios 的 “status code 400”
                    const reason = errorMessage(e);
                    TaskManager.error(`移动中断: ${reason}`);
                    alert(`移动过程中出错: ${reason}`);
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
                loadFolderCallback();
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
                        const result = await showConflictModal(msg, isFolderMergeContext, {
                            requireDeleteForOverwrite: true,
                            requireDeleteForMerge: true
                        });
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
                    throw new Error(`文件夹内容已合并，但清理源文件夹失败: ${errorMessage(delErr)}`);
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
        if (!hasUiPermission('move')) return alert('当前账号没有移动权限');
        if (!selectedMoveTargetId) return;
        
        confirmMoveBtn.disabled = true;
        confirmMoveBtn.textContent = '处理中...';
        
        // 启动智能移动
        await SmartMover.start(selectedItems, selectedMoveTargetId, items, reloadCurrentView);
    });


    // 上传功能
    async function getFolderContentsForUpload(encryptedId, signal) {
        try {
            const res = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`, { signal });
            return res.data.contents;
        } catch (e) {
            if (signal?.aborted) throw e;
            return { folders: [], files: [] };
        }
    }

    async function ensureRemotePath(pathStr, rootId, signal) {
        if (!pathStr || pathStr === '' || pathStr === '.') return rootId;
        const parts = pathStr.split('/').filter(p => p.trim() !== '');
        let currentId = rootId;
        for (const part of parts) {
            if (signal?.aborted) throw signal.reason || createUploadAbortError();
            const contents = await getFolderContentsForUpload(currentId, signal);
            const existingFolder = contents.folders.find(f => f.name === part);
            if (existingFolder) {
                currentId = existingFolder.encrypted_id;
                TaskManager.show(`进入目录: ${part}`, 'fas fa-folder-open');
            } else {
                TaskManager.show(`创建目录: ${part}`, 'fas fa-folder-plus');
                try {
                    // 注意：这里的 parentId 需要是加密 ID
                    await axios.post('/api/folder/create', { name: part, parentId: currentId }, { signal });
                    
                    // 需要重新查询以获取新创建文件夹的加密 ID
                    const updatedContents = await getFolderContentsForUpload(currentId, signal);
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

    // =================================================================================
    // 上传：并发 + 失败重试 + S3 预签名直传 + 客户端缩略图
    // =================================================================================
    const UPLOAD_CONCURRENCY = 3;                    // 同时上传的文件数
    const UPLOAD_MAX_RETRIES = 2;                    // 网络抖动 / 5xx 时的重试次数
    const DIRECT_UPLOAD_MIN_BYTES = 4 * 1024 * 1024; // ≥ 4 MB 优先走 S3 直传（不经过 Worker）
    const PROXY_UPLOAD_MAX_BYTES = 95 * 1024 * 1024; // Worker 单次请求体上限

    const createUploadAbortError = () => Object.assign(new Error('上传已取消'), { name: 'AbortError' });

    function isOperationCancelled(operation) {
        return !!operation?.cancelled || !!operation?.controller?.signal?.aborted;
    }

    function throwIfOperationCancelled(operation) {
        if (isOperationCancelled(operation)) throw operation.cancelError;
    }

    function sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(signal.reason instanceof Error ? signal.reason : createUploadAbortError());
                return;
            }
            let timer;
            const cleanup = () => signal?.removeEventListener('abort', onAbort);
            const onAbort = () => {
                clearTimeout(timer);
                cleanup();
                reject(signal.reason instanceof Error ? signal.reason : createUploadAbortError());
            };
            timer = setTimeout(() => {
                cleanup();
                resolve();
            }, ms);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    function isRetryableError(error) {
        const status = error && error.response && error.response.status;
        if (status) return status >= 500 || status === 429 || status === 408;
        return true; // 没有响应：网络错误 / 超时
    }

    async function withRetry(fn, label, operation) {
        let lastError;
        for (let attempt = 0; attempt <= UPLOAD_MAX_RETRIES; attempt++) {
            throwIfOperationCancelled(operation);
            try {
                const result = await fn(attempt);
                throwIfOperationCancelled(operation);
                return result;
            } catch (error) {
                if (isOperationCancelled(operation)) throw operation.cancelError;
                lastError = error;
                if (error.message === 'UNSUPPORTED' || !isRetryableError(error) || attempt === UPLOAD_MAX_RETRIES) break;
                const delay = 800 * Math.pow(2, attempt);
                TaskManager.show(`${label} 失败，${delay / 1000} 秒后重试 (${attempt + 1}/${UPLOAD_MAX_RETRIES})`, 'fas fa-redo');
                await sleep(delay, operation.controller.signal);
            }
        }
        throw lastError;
    }

    // 客户端生成图片缩略图（后端会单独存为 thumb 对象，网格预览不再加载原图）
    async function createImageThumbnail(file, maxSize = 256) {
        if (!file.type || !file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.size === 0) return null;
        if (typeof createImageBitmap !== 'function') return null;
        try {
            let bitmap;
            try {
                bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
            } catch (e) {
                bitmap = await createImageBitmap(file);
            }
            const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height));
            const width = Math.max(1, Math.round(bitmap.width * scale));
            const height = Math.max(1, Math.round(bitmap.height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
            if (bitmap.close) bitmap.close();
            return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
        } catch (e) {
            return null;
        }
    }

    // 预签名直传：浏览器用 PUT 直接把文件写到 S3
    function putToSignedUrl(url, file, onProgress, signal) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            let settled = false;
            const cleanup = () => signal?.removeEventListener('abort', abortRequest);
            const finish = (handler, value) => {
                if (settled) return;
                settled = true;
                cleanup();
                handler(value);
            };
            const abortRequest = () => {
                try { xhr.abort(); } catch (e) { /* the request may already be complete */ }
                finish(reject, signal?.reason instanceof Error ? signal.reason : createUploadAbortError());
            };

            if (signal?.aborted) {
                finish(reject, signal.reason instanceof Error ? signal.reason : createUploadAbortError());
                return;
            }

            xhr.open('PUT', url, true);
            xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
            xhr.upload.onprogress = onProgress;
            xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
                ? finish(resolve)
                : finish(reject, new Error(`直传失败 (HTTP ${xhr.status})`));
            xhr.onerror = () => finish(reject, new Error('直传网络错误（请确认存储桶已配置 CORS）'));
            xhr.onabort = () => finish(reject, signal?.reason instanceof Error ? signal.reason : createUploadAbortError());
            signal?.addEventListener('abort', abortRequest, { once: true });
            if (signal?.aborted) {
                abortRequest();
                return;
            }
            xhr.send(file);
        });
    }

    async function uploadViaPresign(file, folderId, conflictMode, onProgress, operation) {
        throwIfOperationCancelled(operation);
        let presign;
        try {
            presign = await axios.post('/api/upload/presign', {
                folderId,
                fileName: file.name,
                size: file.size,
                contentType: file.type || 'application/octet-stream',
                conflictMode
            }, { signal: operation.controller.signal });
        } catch (e) {
            // 后端不支持直传时会返回 400 且 supported:false，这里统一成 UNSUPPORTED 交给调用方回退
            if (e.response && e.response.data && e.response.data.supported === false) throw new Error('UNSUPPORTED');
            throw e;
        }
        throwIfOperationCancelled(operation);
        if (!presign.data || !presign.data.supported) throw new Error('UNSUPPORTED');

        await putToSignedUrl(presign.data.url, file, onProgress, operation.controller.signal);
        throwIfOperationCancelled(operation);

        const done = await axios.post('/api/upload/complete', {
            folderId,
            key: presign.data.key,
            ticket: presign.data.ticket,
            name: presign.data.name,
            size: presign.data.size,
            contentType: file.type || 'application/octet-stream',
            conflictMode
        }, { signal: operation.controller.signal });
        if (!done.data || !done.data.success) throw new Error((done.data && done.data.message) || '保存文件记录失败');
    }

    // 代理上传：文件经过 Worker（适合小文件，以及不支持直传的后端）
    async function uploadViaProxy(file, folderId, conflictMode, onProgress, operation) {
        throwIfOperationCancelled(operation);
        const formData = new FormData();
        formData.append('files', file, file.name);
        const thumb = await createImageThumbnail(file);
        throwIfOperationCancelled(operation);
        if (thumb) formData.append('thumb_0', thumb, 'thumb.jpg');

        const res = await axios.post(`/upload?folderId=${encodeURIComponent(folderId)}&conflictMode=${conflictMode}`, formData, {
            headers: { 'Content-Type': 'multipart/form-data' },
            onUploadProgress: onProgress,
            signal: operation.controller.signal
        });

        // 后端会返回每个文件的实际结果，不能只看 HTTP 200
        const results = res.data && Array.isArray(res.data.results) ? res.data.results : [];
        if (res.data && res.data.success === false && results.length === 0) throw new Error(res.data.message || '上传失败');
        if (results.length > 0) {
            const mine = results.find(r => r.name === file.name) || results[0];
            if (!mine || !mine.success) throw new Error((mine && mine.error) || '上传失败');
        }
    }

    async function executeUpload(inputItems, targetEncryptedId) {
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限');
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
        if (activeCancelableOperation) {
            alert('已有任务正在进行，请先等待或取消当前任务');
            return;
        }

        const operation = {
            kind: 'upload',
            controller: new AbortController(),
            cancelled: false,
            cancelError: createUploadAbortError(),
            cancelStatus: '正在取消上传...'
        };
        activeCancelableOperation = operation;
        TaskManager.setCancelable(true, '取消上传');

        try {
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
            const progressByIndex = new Array(queue.length).fill(0);
            let successCount = 0;
            let failCount = 0;
            let started = 0;
            const failedFiles = [];
            const recordFailure = (name, reason) => {
                failCount++;
                failedFiles.push(`${name}${reason ? '（' + reason + '）' : ''}`);
            };
            const pathCache = {}; pathCache[''] = rootId;

            const reportProgress = (index, loaded, label) => {
                progressByIndex[index] = loaded;
                const loadedGlobal = progressByIndex.reduce((a, b) => a + b, 0);
                const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedGlobal * 100) / totalBytes)) : 0;
                TaskManager.update(percent, label);
            };

            // ---------- 阶段一（串行）：解析目录、验重、让用户决定冲突 ----------
            const plan = [];
            for (let i = 0; i < queue.length; i++) {
                if (isOperationCancelled(operation)) break;
                const item = queue[i];
                const file = item.file;
                const relPath = item.path || '';
                let targetFolderId = rootId;
                const statusMsg = `[${i + 1}/${queue.length}] 准备: ${file.name}`;
                if(uploadStatusText) uploadStatusText.textContent = statusMsg;
                TaskManager.show(statusMsg, 'fas fa-file-upload');

                try {
                    if (pathCache[relPath]) targetFolderId = pathCache[relPath];
                    else {
                        targetFolderId = await ensureRemotePath(relPath, rootId, operation.controller.signal);
                        pathCache[relPath] = targetFolderId;
                    }
                    if (isOperationCancelled(operation)) break;

                    let conflictMode = 'rename';
                    let shouldUpload = true;

                    try {
                        const checkRes = await axios.post('/api/file/check', {
                            folderId: targetFolderId,
                            fileName: file.name
                        }, { signal: operation.controller.signal });
                        if (isOperationCancelled(operation)) break;

                        if (checkRes.data.exists) {
                            if (conflictResolutionState.applyToAll && conflictResolutionState.choice) {
                                conflictMode = conflictResolutionState.choice;
                            } else {
                                const result = await showConflictModal(`目标位置已存在文件: "${file.name}"`, false, {
                                    signal: operation.controller.signal
                                });
                                if (isOperationCancelled(operation)) break;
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
                        if (isOperationCancelled(operation)) break;
                        console.warn('验重请求失败，将尝试直接重命名上传:', checkErr);
                    }

                    if (isOperationCancelled(operation)) break;
                    if (shouldUpload) plan.push({ index: i, file, targetFolderId, conflictMode });
                } catch (error) {
                    if (isOperationCancelled(operation)) break;
                    recordFailure(file.name, error.response?.data?.message || error.message || '网络错误');
                }
            }

            // ---------- 阶段二（并发）：真正上传，失败自动重试 ----------
            let cursor = 0;
            const runWorker = async () => {
                while (cursor < plan.length && !isOperationCancelled(operation)) {
                    const task = plan[cursor++];
                    const { index, file, targetFolderId, conflictMode } = task;
                    const label = `[${++started}/${plan.length}] 上传: ${file.name}`;
                    if(uploadStatusText) uploadStatusText.textContent = label;
                    TaskManager.show(label, 'fas fa-cloud-upload-alt');

                    const onProgress = (evt) => reportProgress(index, evt.loaded || 0, label);
                    try {
                        let done = false;
                        if (file.size >= DIRECT_UPLOAD_MIN_BYTES) {
                            try {
                                await withRetry(
                                    () => uploadViaPresign(file, targetFolderId, conflictMode, onProgress, operation),
                                    file.name,
                                    operation
                                );
                                done = true;
                            } catch (directError) {
                                if (isOperationCancelled(operation)) return;
                                const unsupported = directError.message === 'UNSUPPORTED';
                                if (unsupported && file.size > PROXY_UPLOAD_MAX_BYTES) {
                                    throw new Error('当前存储后端不支持直传，文件超过 95 MB，无法上传');
                                }
                                // 后端不支持直传，或直传失败但文件不大：回退到代理上传
                                if (unsupported || file.size <= PROXY_UPLOAD_MAX_BYTES) {
                                    console.warn('直传不可用，改用代理上传:', directError.message);
                                } else {
                                    throw directError;
                                }
                            }
                        }
                        if (!done && !isOperationCancelled(operation)) {
                            await withRetry(
                                () => uploadViaProxy(file, targetFolderId, conflictMode, onProgress, operation),
                                file.name,
                                operation
                            );
                        }
                        if (isOperationCancelled(operation)) return;
                        progressByIndex[index] = file.size;
                        successCount++;
                    } catch (error) {
                        if (isOperationCancelled(operation)) return;
                        recordFailure(file.name, error.response?.data?.message || error.message || '网络错误');
                    }
                }
            };

            if (plan.length > 0 && !isOperationCancelled(operation)) {
                const workers = [];
                for (let w = 0; w < Math.min(UPLOAD_CONCURRENCY, plan.length); w++) workers.push(runWorker());
                await Promise.all(workers);
            }

            let resultMsg = `上传结束。\n成功: ${successCount}\n失败: ${failCount}`;
            if (failedFiles.length > 0) {
                resultMsg += `\n\n失败明细：\n` + failedFiles.slice(0, 10).join('\n');
                if (failedFiles.length > 10) resultMsg += `\n... 其余 ${failedFiles.length - 10} 项`;
            }
            if (isOperationCancelled(operation)) {
                TaskManager.cancelled(`上传已取消 · 已完成 ${successCount}/${queue.length} 个`);
                operation.hideDelay = 2500;
            } else if (failCount > 0) {
                alert(resultMsg);
                TaskManager.error ? TaskManager.error('部分文件上传失败') : TaskManager.show('部分文件上传失败');
                operation.hideDelay = 3000;
            } else {
                TaskManager.success('所有文件上传完成');
                operation.hideDelay = 2000;
            }

            setTimeout(() => {
                if(uploadForm) uploadForm.reset();
                if(uploadStatusText) uploadStatusText.textContent = '';
                reloadCurrentView();
                updateQuota();
            }, 1000);
        } finally {
            TaskManager.setCancelable(false);
            if (activeCancelableOperation === operation) {
                activeCancelableOperation = null;
                TaskManager.hide(operation.hideDelay ?? 2000);
            }
        }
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
    
    // 顶栏按钮 / 面包屑等：事件委托代替内联 on* 属性（配合 CSP script-src 'self'）
    const pageActions = {
        reload: () => location.reload(),
        go: (path) => { if (path) window.location.href = path; }
    };
    document.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target : null;
        const el = target ? target.closest('[data-action]') : null;
        if (!el) return;
        if (el.tagName === 'A') e.preventDefault();
        const fn = pageActions[el.dataset.action];
        if (typeof fn === 'function') fn(el.dataset.arg);
    });

    // 缩略图加载失败时回退为图标；视频缩略图读取首帧后暂停。
    // error / loadeddata 不会冒泡，所以用捕获阶段监听。
    document.addEventListener('error', (e) => {
        const el = e.target;
        if (!el || !el.dataset || el.dataset.thumbFallback === undefined) return;
        const icon = document.createElement('i');
        icon.className = el.dataset.iconClass || '';
        icon.style.color = el.dataset.iconColor || '';
        if (el.parentNode) el.parentNode.replaceChild(icon, el);
    }, true);
    document.addEventListener('loadeddata', (e) => {
        const el = e.target;
        if (el && el.dataset && el.dataset.thumbVideo !== undefined && typeof el.pause === 'function') el.pause();
    }, true);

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

    // 取消解锁时返回打开加密目录前所在的父目录。
    function cancelUnlock() {
        const parentFolderId = pendingUnlockParentFolderId;
        const lockedFolderId = pendingUnlockFolderId;
        if (unlockModal) unlockModal.style.display = 'none';
        pendingUnlockFolderId = null;
        pendingUnlockParentFolderId = null;
        if (unlockPasswordInput) unlockPasswordInput.value = '';

        if (!parentFolderId) return;
        // 锁定目录刚被 pushState 到历史记录中；回退到父目录的历史项，并重载其内容。
        if (window.location.pathname === `/view/${lockedFolderId}`) window.history.back();
        loadFolder(parentFolderId, { pushHistory: false });
    }

    const cancelUnlockBtn = document.getElementById('cancelUnlockBtn');
    if (cancelUnlockBtn) cancelUnlockBtn.addEventListener('click', cancelUnlock);

    // ESC 与“取消”按钮行为一致。
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && unlockModal && unlockModal.style.display === 'block') {
            cancelUnlock();
        }
    });

    // =================================================================================
    // 第二梯队功能：直链下载 / 预览增强 / 收藏 / 标签 / 批量重命名 / 版本 / 账户
    // =================================================================================

    // ---------- 通用小工具 ----------
    function showModal(id) { const el = document.getElementById(id); if (el) el.style.display = 'block'; }
    function hideModal(id) { const el = document.getElementById(id); if (el) el.style.display = 'none'; }
    function isAnyModalOpen() {
        return Array.from(document.querySelectorAll('.modal')).some(m => m.style.display && m.style.display !== 'none');
    }
    function selectedEntries() {
        return Array.from(selectedItems).map(idStr => {
            const [type, id] = parseItemId(idStr);
            return { type, id, idStr, item: items.find(i => getItemId(i) === idStr) };
        }).filter(entry => entry.item);
    }
    function makeButton(label, className, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
    }
    function errorMessage(e) {
        return (e && e.response && e.response.data && e.response.data.message) || (e && e.message) || '未知错误';
    }

    function renderQrSvg(text) {
        try {
            if (typeof qrcode !== 'function') return '';
            const qr = qrcode(0, 'M');
            qr.addData(text);
            qr.make();
            return qr.createSvgTag({ scalable: true, margin: 2 });
        } catch (e) {
            console.warn('二维码生成失败:', e);
            return '';
        }
    }

    // ---------- 下载：优先 S3 预签名直链，不支持时回退到代理 ----------
    function triggerDownload(url, name) {
        const link = document.createElement('a');
        link.href = url;
        if (name) link.download = name;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    async function downloadSingleFile(item) {
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        if (!item || item.type !== 'file') return;
        try {
            const res = await axios.get(`/api/file/presign/${encodeURIComponent(item.message_id)}`);
            if (res.data && res.data.supported && res.data.url) {
                triggerDownload(res.data.url, item.name);
                return;
            }
        } catch (e) {
            // 后端不支持直链或生成失败：回退到代理下载
        }
        triggerDownload(`/download/proxy/${encodeURIComponent(item.message_id)}`, item.name);
    }

    // ---------- 预览：代码高亮 / Markdown / PDF / 音视频流 ----------
    const HLJS_LANG_ALIASES = {
        h: 'c', hpp: 'cpp', cc: 'cpp', js: 'javascript', mjs: 'javascript', ts: 'typescript',
        py: 'python', rb: 'ruby', yml: 'yaml', sh: 'bash', zsh: 'bash', html: 'xml', htm: 'xml',
        svg: 'xml', md: 'markdown', conf: 'ini', log: 'plaintext', txt: 'plaintext',
        cs: 'csharp', rs: 'rust', kt: 'kotlin'
    };
    const TEXT_PREVIEW_EXTENSIONS = [
        'txt','md','markdown','js','mjs','ts','tsx','jsx','html','htm','css','scss','less','json','xml','svg',
        'py','java','c','cpp','h','hpp','go','rs','rb','php','sh','bash','zsh','sql','yaml','yml','toml',
        'ini','conf','log','vue','kt','swift','lua','pl','diff','patch','csv'
    ];

    function renderCodeHtml(text, ext) {
        if (typeof hljs === 'undefined') return `<pre>${escapeHtml(text)}</pre>`;
        const language = HLJS_LANG_ALIASES[ext] || ext;
        try {
            if (hljs.getLanguage(language)) {
                return `<pre><code class="hljs">${hljs.highlight(text, { language, ignoreIllegals: true }).value}</code></pre>`;
            }
            return `<pre><code class="hljs">${hljs.highlightAuto(text).value}</code></pre>`;
        } catch (e) {
            return `<pre>${escapeHtml(text)}</pre>`;
        }
    }

    function renderMarkdownHtml(text) {
        if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') return `<pre>${escapeHtml(text)}</pre>`;
        try {
            return `<div class="markdown-body">${DOMPurify.sanitize(marked.parse(text))}</div>`;
        } catch (e) {
            return `<pre>${escapeHtml(text)}</pre>`;
        }
    }

    async function openPreview(item) {
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        const ext = item.name ? item.name.split('.').pop().toLowerCase() : '';
        const mimetype = item.mimetype || '';
        const previewUrl = `/api/file/preview/${encodeURIComponent(item.message_id)}`;
        const downloadUrl = `/download/proxy/${encodeURIComponent(item.message_id)}`;

        TaskManager.show('正在加载预览...', 'fas fa-eye');
        if (modalContent) modalContent.innerHTML = '<p>正在加载...</p>';
        if (previewModal) previewModal.style.display = 'flex';

        let content = '';
        try {
            if (['jpg','jpeg','png','gif','webp','svg','bmp','ico','avif'].includes(ext) || mimetype.startsWith('image/')) {
                content = `<img src="${previewUrl}" alt="${escapeHtml(item.name)}">`;
            } else if (['mp4','webm','mov','m4v','ogv'].includes(ext) || mimetype.startsWith('video/')) {
                content = `<video src="${previewUrl}" controls preload="metadata" style="max-width:100%; max-height:100%;"></video>`;
            } else if (['mp3','wav','ogg','flac','m4a','aac','opus'].includes(ext) || mimetype.startsWith('audio/')) {
                content = `<div style="padding:40px; text-align:center;">
                    <i class="fas fa-file-audio" style="font-size:64px; color:#007bff;"></i>
                    <p style="margin:20px 0;">${escapeHtml(item.name)}</p>
                    <audio src="${previewUrl}" controls></audio>
                </div>`;
            } else if (ext === 'pdf' || mimetype === 'application/pdf') {
                content = `<iframe src="${previewUrl}" title="${escapeHtml(item.name)}"></iframe>`;
            } else if (TEXT_PREVIEW_EXTENSIONS.includes(ext) || mimetype.startsWith('text/')) {
                const res = await axios.get(previewUrl, { responseType: 'text', transformResponse: [(data) => data] });
                const text = typeof res.data === 'string' ? res.data : String(res.data ?? '');
                content = (ext === 'md' || ext === 'markdown') ? renderMarkdownHtml(text) : renderCodeHtml(text, ext);
            } else {
                content = `<div class="no-preview"><i class="fas fa-file" style="font-size:48px;margin-bottom:20px;"></i><p>不支持预览此类型</p><a href="${downloadUrl}" class="upload-link-btn">下载文件</a></div>`;
            }
            TaskManager.success('预览就绪');
        } catch (e) {
            content = `<p style="color:#dc3545;">无法预览: ${escapeHtml(errorMessage(e))}</p>`;
            TaskManager.error('预览失败');
        }
        if (modalContent) modalContent.innerHTML = content;
    }

    // ---------- 虚拟视图：收藏 / 最近 / 标签 ----------
    const VIRTUAL_VIEWS = {
        starred: { title: '收藏', icon: 'fas fa-star', url: '/api/items/starred' },
        recent: { title: '最近访问', icon: 'fas fa-clock', url: '/api/items/recent' },
        tag: { title: '标签', icon: 'fas fa-tags', url: '/api/items/tag' },
    };

    function updateViewButtons() {
        const map = { starred: 'starredViewBtn', recent: 'recentViewBtn', tag: 'tagsViewBtn' };
        Object.entries(map).forEach(([kind, id]) => {
            const el = document.getElementById(id);
            if (el) el.classList.toggle('active-view', !!virtualView && virtualView.kind === kind);
        });
        // 虚拟视图与回收站都没有可上传的当前目录；同时遵循写入权限。
        const uploadBtn = document.getElementById('showUploadModalBtn');
        if (uploadBtn) uploadBtn.style.display = hasUiPermission('write') && !virtualView && !isTrashMode ? '' : 'none';
    }

    async function loadVirtualView(kind, tag = null) {
        if (!hasUiPermission('storageRead')) {
            alert('当前账号没有存储源读取权限');
            return;
        }
        folderLoadGeneration++;
        const view = VIRTUAL_VIEWS[kind];
        if (!view) return;

        isTrashMode = false;
        virtualView = { kind, tag };
        currentFolderId = null;
        currentMountRootId = null;
        lastClickedId = null;
        selectedItems.clear();
        updateContextMenuState(false);
        updateViewButtons();
        if (trashBanner) trashBanner.style.display = 'none';

        if (breadcrumb) {
            breadcrumb.innerHTML = `<span><i class="${view.icon}"></i> ${view.title}${tag ? '：' + escapeHtml(tag) : ''}</span>
                <a href="#" id="exitVirtualLink" style="margin-left:15px; font-size:0.9rem; color:#007bff; text-decoration:none; cursor:pointer;">
                    <i class="fas fa-sign-out-alt"></i> 返回根目录
                </a>`;
            const exitLink = document.getElementById('exitVirtualLink');
            if (exitLink) exitLink.onclick = (e) => { e.preventDefault(); window.location.href = '/'; };
        }

        try {
            const url = kind === 'tag' ? `${view.url}?tag=${encodeURIComponent(tag || '')}` : view.url;
            const res = await axios.get(url);
            items = [...(res.data.folders || []), ...(res.data.files || [])];
            renderItems(items);
        } catch (e) {
            if (itemGrid) itemGrid.innerHTML = `<div class="error-msg" style="text-align:center; padding:20px; color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</div>`;
        }
    }

    // 普通目录视图与虚拟视图的统一刷新入口
    function reloadCurrentView() {
        if (virtualView) return loadVirtualView(virtualView.kind, virtualView.tag);
        return loadFolder(currentFolderId);
    }

    // ---------- 收藏 ----------
    async function toggleStar() {
        if (!hasUiPermission('storageRead') || !hasUiPermission('write')) return alert('收藏操作需要存储源读取和写入权限');
        const targets = selectedEntries();
        if (targets.length === 0) return;
        const next = !targets[0].item.starred;
        TaskManager.show(next ? '正在收藏...' : '正在取消收藏...', 'fas fa-star');

        const failures = [];
        for (const target of targets) {
            try {
                await axios.post('/api/item/meta', { itemType: target.type, itemId: target.id, starred: next });
            } catch (e) {
                failures.push(errorMessage(e));
            }
        }
        if (failures.length > 0) {
            TaskManager.error(`${failures.length} 个项目操作失败：${failures[0]}`);
            alert(`收藏操作失败: ${failures[0]}`);
        } else TaskManager.success(next ? '已收藏' : '已取消收藏');
        selectedItems.clear();
        reloadCurrentView();
    }

    // ---------- 标签 ----------
    let tagsTargetId = null;

    async function loadTagSuggestions() {
        const box = document.getElementById('tagsSuggestions');
        if (!box) return;
        try {
            const res = await axios.get('/api/tags');
            const tags = res.data.tags || [];
            box.innerHTML = '';
            if (tags.length === 0) {
                box.innerHTML = '<span class="section-note">还没有任何标签</span>';
                return;
            }
            tags.forEach(tag => {
                const chip = document.createElement('span');
                chip.className = 'tag-chip';
                chip.textContent = tag.name;
                chip.addEventListener('click', () => {
                    const input = document.getElementById('tagsInput');
                    const current = input.value.split(/[，,]/).map(v => v.trim()).filter(Boolean);
                    if (!current.includes(tag.name)) current.push(tag.name);
                    input.value = current.join(', ');
                });
                box.appendChild(chip);
            });
        } catch (e) {
            box.innerHTML = '';
        }
    }

    function openTagsModal() {
        if (!hasUiPermission('storageRead') || !hasUiPermission('write')) return alert('标签操作需要存储源读取和写入权限');
        const entries = selectedEntries();
        if (entries.length !== 1 || entries[0].type !== 'file') return;
        const { id, item } = entries[0];
        tagsTargetId = id;
        const input = document.getElementById('tagsInput');
        if (input) {
            input.value = item.tags ? String(item.tags).split(',').join(', ') : '';
            input.focus();
        }
        showModal('tagsModal');
        loadTagSuggestions();
    }

    async function saveTags() {
        if (!hasUiPermission('storageRead') || !hasUiPermission('write')) return alert('标签操作需要存储源读取和写入权限');
        if (!tagsTargetId) return;
        const raw = document.getElementById('tagsInput').value;
        try {
            await axios.post('/api/item/meta', { itemType: 'file', itemId: tagsTargetId, tags: raw });
            hideModal('tagsModal');
            TaskManager.success('标签已更新');
            reloadCurrentView();
        } catch (e) {
            alert('保存失败: ' + errorMessage(e));
        }
    }

    async function openTagList() {
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        const body = document.getElementById('tagListBody');
        if (!body) return;
        showModal('tagListModal');
        body.innerHTML = '加载中...';
        try {
            const res = await axios.get('/api/tags');
            const tags = res.data.tags || [];
            if (tags.length === 0) {
                body.innerHTML = '<p class="section-note">还没有任何标签。在文件上右键 → “标签” 即可添加。</p>';
                return;
            }
            const list = document.createElement('div');
            list.className = 'tag-list';
            tags.forEach(tag => {
                const chip = document.createElement('span');
                chip.className = 'tag-chip';
                chip.innerHTML = `${escapeHtml(tag.name)}<span class="count">${tag.count}</span>`;
                chip.addEventListener('click', () => {
                    hideModal('tagListModal');
                    loadVirtualView('tag', tag.name);
                });
                list.appendChild(chip);
            });
            body.innerHTML = '';
            body.appendChild(list);
        } catch (e) {
            body.innerHTML = `<p style="color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</p>`;
        }
    }

    // ---------- 批量重命名 ----------
    let batchRows = [];

    function openBatchRename() {
        if (!hasUiPermission('rename')) return alert('当前账号没有重命名权限');
        const entries = selectedEntries();
        if (entries.length < 2) return alert('请选择至少 2 个项目');
        const list = document.getElementById('batchRenameList');
        if (!list) return;

        batchRows = [];
        list.innerHTML = '';
        entries.forEach(({ type, id, item }) => {
            const row = document.createElement('div');
            row.className = 'batch-row';

            const oldName = document.createElement('div');
            oldName.className = 'old-name';
            oldName.title = item.name;
            oldName.innerHTML = `<i class="${getIconClass(item)}"></i> ${escapeHtml(item.name)}`;

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'form-control';
            input.value = item.name;
            input.dataset.original = item.name;
            input.addEventListener('input', () => row.classList.toggle('changed', input.value !== input.dataset.original));

            row.appendChild(oldName);
            row.appendChild(input);
            list.appendChild(row);
            batchRows.push({ type, id, input });
        });

        ['batchPrefix', 'batchSuffix', 'batchFind', 'batchReplace'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        showModal('batchRenameModal');
    }

    // 把“前缀 / 后缀 / 查找替换”一次性应用到列表中的所有名称
    function applyBatchTools() {
        const prefix = document.getElementById('batchPrefix').value;
        const suffix = document.getElementById('batchSuffix').value;
        const find = document.getElementById('batchFind').value;
        const replace = document.getElementById('batchReplace').value;
        batchRows.forEach(({ input }) => {
            let name = input.dataset.original;
            if (find) name = name.split(find).join(replace);
            name = prefix + name + suffix;
            input.value = name;
            input.dispatchEvent(new Event('input'));
        });
    }

    async function submitBatchRename() {
        if (!hasUiPermission('rename')) return alert('当前账号没有重命名权限');
        const payload = batchRows
            .filter(row => row.input.value !== row.input.dataset.original)
            .map(row => ({ type: row.type, id: row.id, name: row.input.value }));
        if (payload.length === 0) return alert('没有需要重命名的项目（名称未修改）');

        // 失败明细里显示用户填写的新名称，而不是难以辨认的 ID
        const submittedNames = new Map(payload.map(item => [`${item.type}:${item.id}`, item.name]));

        const confirmBtn = document.getElementById('confirmBatchRenameBtn');
        confirmBtn.disabled = true;
        try {
            const res = await axios.post('/api/rename/batch', { items: payload });
            const results = res.data.results || [];
            const failed = results.filter(r => !r.success);
            const list = document.getElementById('batchRenameList');
            list.innerHTML = `<div class="batch-result">
                <p class="ok">成功 ${results.length - failed.length} 项，失败 ${failed.length} 项</p>
                ${failed.map(r => {
                    const name = submittedNames.get(`${r.type}:${r.id}`) || r.name || String(r.id || '');
                    return `<p class="fail">${escapeHtml(name)}：${escapeHtml(r.message || '失败')}</p>`;
                }).join('')}
            </div>`;
            if (failed.length === 0) setTimeout(() => hideModal('batchRenameModal'), 800);
            selectedItems.clear();
            reloadCurrentView();
        } catch (e) {
            alert('批量重命名失败: ' + errorMessage(e));
        } finally {
            confirmBtn.disabled = false;
        }
    }

    // ---------- 历史版本 ----------
    let versionsFile = null;

    async function openVersions() {
        if (!hasUiPermission('storageRead')) return alert('当前账号没有存储源读取权限');
        const entries = selectedEntries();
        if (entries.length !== 1 || entries[0].type !== 'file') return;
        versionsFile = { id: entries[0].id, name: entries[0].item.name };
        showModal('versionsModal');
        await loadVersions();
    }

    async function loadVersions() {
        const list = document.getElementById('versionsList');
        const info = document.getElementById('versionsInfo');
        const clearBtn = document.getElementById('clearVersionsBtn');
        if (!versionsFile || !list) return;

        list.innerHTML = '加载中...';
        try {
            const res = await axios.get(`/api/file/versions?messageId=${encodeURIComponent(versionsFile.id)}`);
            const versions = res.data.versions || [];
            const current = res.data.current || {};
            info.textContent = `当前版本：${formatSize(current.size)}，${current.date ? new Date(current.date).toLocaleString() : '未知时间'}。最多保留最近 ${res.data.maxVersions} 个历史版本。`;
            if (clearBtn) clearBtn.style.display = versions.length && hasUiPermission('delete') ? '' : 'none';

            if (versions.length === 0) {
                list.innerHTML = '<div class="batch-result">暂无历史版本。覆盖上传或在线编辑保存后，旧内容会自动出现在这里。</div>';
                return;
            }

            list.innerHTML = '';
            versions.forEach((version, index) => {
                const row = document.createElement('div');
                row.className = 'version-row';

                const meta = document.createElement('div');
                meta.innerHTML = `<div>版本 ${versions.length - index} · ${formatSize(version.size)}</div>
                    <div class="meta">${new Date(version.createdAt).toLocaleString()}${version.storageType ? ' · ' + escapeHtml(version.storageType) : ''}</div>`;

                const actions = document.createElement('div');
                actions.className = 'actions';
                if (hasUiPermission('storageRead')) {
                    actions.appendChild(makeButton('下载', 'btn btn-sm', () => {
                        window.open(`/api/file/version/download?messageId=${encodeURIComponent(versionsFile.id)}&versionId=${version.id}`, '_blank');
                    }));
                }
                if (hasUiPermission('write')) {
                    actions.appendChild(makeButton('恢复', 'btn btn-sm primary-btn', () => restoreVersion(version.id)));
                }
                if (hasUiPermission('delete')) {
                    actions.appendChild(makeButton('删除', 'btn btn-sm danger-btn', () => deleteVersion(version.id)));
                }

                row.appendChild(meta);
                row.appendChild(actions);
                list.appendChild(row);
            });
        } catch (e) {
            list.innerHTML = `<div class="batch-result fail">加载失败: ${escapeHtml(errorMessage(e))}</div>`;
        }
    }

    async function restoreVersion(versionId) {
        if (!hasUiPermission('write')) return alert('当前账号没有写入权限');
        if (!versionsFile) return;
        if (!confirm('确定恢复到此版本？当前内容会作为新版本保留。')) return;
        try {
            await axios.post('/api/file/version/restore', { messageId: versionsFile.id, versionId });
            TaskManager.success('已恢复');
            hideModal('versionsModal');
            reloadCurrentView();
            updateQuota();
        } catch (e) {
            alert('恢复失败: ' + errorMessage(e));
        }
    }

    async function deleteVersion(versionId) {
        if (!hasUiPermission('delete')) return alert('当前账号没有删除权限');
        if (!versionsFile) return;
        if (!confirm('确定删除此历史版本？此操作无法撤销。')) return;
        try {
            await axios.post('/api/file/version/delete', { messageId: versionsFile.id, versionId });
            await loadVersions();
            updateQuota();
        } catch (e) {
            alert('删除失败: ' + errorMessage(e));
        }
    }

    async function clearVersions() {
        if (!hasUiPermission('delete')) return alert('当前账号没有删除权限');
        if (!versionsFile) return;
        if (!confirm('确定清空全部历史版本？此操作无法撤销。')) return;
        try {
            await axios.post('/api/file/versions/clear', { messageId: versionsFile.id });
            await loadVersions();
            updateQuota();
        } catch (e) {
            alert('清空失败: ' + errorMessage(e));
        }
    }

    // ---------- 账户与安全：会话 / 两步验证 / 用量 / 操作记录 ----------
    let accountTab = 'sessions';

    function openAccountModal(tab) {
        showModal('accountModal');
        switchAccountTab(tab || accountTab);
    }

    function switchAccountTab(tab) {
        accountTab = tab;
        document.querySelectorAll('#accountTabs .tab-btn').forEach(button => {
            button.classList.toggle('active', button.dataset.tab === tab);
        });
        const body = document.getElementById('accountTabBody');
        if (!body) return;
        body.innerHTML = '加载中...';
        if (tab === 'sessions') renderSessions(body);
        else if (tab === 'twofa') renderTwoFactor(body);
        else if (tab === 'usage') renderUsage(body);
        else renderAuditLog(body);
    }

    function summarizeUserAgent(ua) {
        if (!ua) return '未知设备';
        const browser = /Edg\//.test(ua) ? 'Edge'
            : /Chrome\//.test(ua) ? 'Chrome'
            : /Firefox\//.test(ua) ? 'Firefox'
            : /Safari\//.test(ua) ? 'Safari'
            : '浏览器';
        const os = /Windows/.test(ua) ? 'Windows'
            : /Android/.test(ua) ? 'Android'
            : /iPhone|iPad/.test(ua) ? 'iOS'
            : /Mac OS X/.test(ua) ? 'macOS'
            : /Linux/.test(ua) ? 'Linux'
            : '';
        return os ? `${browser} · ${os}` : browser;
    }

    async function renderSessions(body) {
        try {
            const res = await axios.get('/api/sessions');
            const sessions = res.data.sessions || [];
            body.innerHTML = `
                <p class="section-note">共 ${sessions.length} 个登录会话。发现陌生设备时请立即撤销。</p>
                <div style="margin-bottom:10px;"><button type="button" class="btn btn-sm danger-btn" id="revokeOthersBtn">撤销其他会话</button></div>
                <table class="data-table">
                    <thead><tr><th>设备</th><th>IP</th><th>登录时间</th><th>过期时间</th><th></th></tr></thead>
                    <tbody>
                        ${sessions.map(session => `
                            <tr>
                                <td>${escapeHtml(summarizeUserAgent(session.userAgent))}${session.current ? ' <span class="badge badge-current">当前</span>' : ''}</td>
                                <td>${escapeHtml(session.ip || '-')}</td>
                                <td>${session.createdAt ? new Date(session.createdAt).toLocaleString() : '-'}</td>
                                <td>${new Date(session.expiresAt).toLocaleString()}</td>
                                <td>${session.current ? '' : `<button type="button" class="btn btn-sm danger-btn" data-session-id="${session.id}">撤销</button>`}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>`;

            const revokeOthers = document.getElementById('revokeOthersBtn');
            if (revokeOthers) revokeOthers.addEventListener('click', async () => {
                if (!confirm('确定撤销除当前设备外的全部会话？')) return;
                try {
                    await axios.post('/api/sessions/revoke-others');
                    renderSessions(body);
                } catch (e) {
                    alert('操作失败: ' + errorMessage(e));
                }
            });

            body.querySelectorAll('[data-session-id]').forEach(button => {
                button.addEventListener('click', async () => {
                    try {
                        await axios.delete(`/api/sessions/${button.dataset.sessionId}`);
                        renderSessions(body);
                    } catch (e) {
                        alert('撤销失败: ' + errorMessage(e));
                    }
                });
            });
        } catch (e) {
            body.innerHTML = `<p style="color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</p>`;
        }
    }

    function showBackupCodes(container, codes) {
        container.innerHTML = `
            <p><strong>请立即保存恢复码</strong>（只显示这一次）：</p>
            <div class="backup-codes">${codes.map(code => `<span>${escapeHtml(code)}</span>`).join('')}</div>
            <button type="button" class="btn btn-sm" id="copyBackupCodesBtn">复制恢复码</button>`;
        const copyBtn = document.getElementById('copyBackupCodesBtn');
        if (copyBtn) copyBtn.addEventListener('click', () => {
            navigator.clipboard.writeText(codes.join('\n')).then(() => { copyBtn.textContent = '已复制'; });
        });
    }

    async function renderTwoFactor(body) {
        try {
            const res = await axios.get('/api/2fa/status');
            if (res.data.enabled) {
                body.innerHTML = `
                    <p>两步验证 <span class="badge badge-current">已开启</span>，剩余恢复码 ${res.data.backupCodesLeft} 个。</p>
                    <div class="inline-form">
                        <input type="password" id="twofaPassword" class="form-control" placeholder="当前密码（普通用户可留空）">
                        <input type="text" id="twofaCode" class="form-control" placeholder="验证码 / 恢复码">
                        <button type="button" class="btn danger-btn" id="twofaDisableBtn">关闭两步验证</button>
                    </div>
                    <div class="inline-form">
                        <input type="password" id="twofaRegenPassword" class="form-control" placeholder="当前密码（普通用户可留空）">
                        <button type="button" class="btn" id="twofaRegenBtn">重新生成恢复码</button>
                    </div>
                    <div id="twofaResult"></div>`;

                document.getElementById('twofaDisableBtn').addEventListener('click', async () => {
                    const password = document.getElementById('twofaPassword').value;
                    const code = document.getElementById('twofaCode').value.trim();
                    if (!code) return alert('请输入验证码（或恢复码）');
                    try {
                        await axios.post('/api/2fa/disable', { password, code });
                        renderTwoFactor(body);
                    } catch (e) {
                        alert('关闭失败: ' + errorMessage(e));
                    }
                });

                document.getElementById('twofaRegenBtn').addEventListener('click', async () => {
                    const password = document.getElementById('twofaRegenPassword').value;
                    try {
                        const regen = await axios.post('/api/2fa/backup-codes', { password });
                        showBackupCodes(document.getElementById('twofaResult'), regen.data.backupCodes || []);
                    } catch (e) {
                        alert('生成失败: ' + errorMessage(e));
                    }
                });
                return;
            }

            body.innerHTML = `
                <p>两步验证未开启。开启后，登录时除了密码还需要输入身份验证器应用生成的 6 位验证码。</p>
                <div class="inline-form">
                    <input type="password" id="twofaPassword" class="form-control" placeholder="当前密码（普通用户可留空）">
                    <button type="button" class="btn primary-btn" id="twofaSetupBtn">开始设置</button>
                </div>
                <div id="twofaResult"></div>`;

            document.getElementById('twofaSetupBtn').addEventListener('click', async () => {
                const password = document.getElementById('twofaPassword').value;
                try {
                    const setup = await axios.post('/api/2fa/setup', { password });
                    const result = document.getElementById('twofaResult');
                    result.innerHTML = `
                        <div class="twofa-setup">
                            <p>用身份验证器应用（Google Authenticator / 1Password 等）扫描二维码，或手动输入密钥：</p>
                            <div class="qr-box">${renderQrSvg(setup.data.otpauthUri)}</div>
                            <div class="secret-code">${escapeHtml(setup.data.secret)}</div>
                            <div class="inline-form" style="justify-content:center;">
                                <input type="text" id="twofaCode" class="form-control" placeholder="输入 6 位验证码" inputmode="numeric" maxlength="6">
                                <button type="button" class="btn primary-btn" id="twofaEnableBtn">验证并开启</button>
                            </div>
                        </div>`;
                    document.getElementById('twofaEnableBtn').addEventListener('click', async () => {
                        const code = document.getElementById('twofaCode').value.trim();
                        if (!code) return alert('请输入验证码');
                        try {
                            const enabled = await axios.post('/api/2fa/enable', { code });
                            body.innerHTML = '<p>两步验证 <span class="badge badge-current">已开启</span>。</p><div id="twofaResult"></div>';
                            showBackupCodes(document.getElementById('twofaResult'), enabled.data.backupCodes || []);
                        } catch (e) {
                            alert('开启失败: ' + errorMessage(e));
                        }
                    });
                } catch (e) {
                    alert('设置失败: ' + errorMessage(e));
                }
            });
        } catch (e) {
            body.innerHTML = `<p style="color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</p>`;
        }
    }

    async function renderUsage(body) {
        try {
            const res = await axios.get('/api/user/metrics?days=14');
            if (res.data.disabled) {
                body.innerHTML = `<p class="section-note">${escapeHtml(res.data.message || '用量统计已关闭')}。需要查看请联系管理员在管理面板开启。</p>`;
                return;
            }
            const series = res.data.series || [];
            const totals = series.reduce((acc, day) => {
                acc.upload += day.upload || 0;
                acc.uploadBytes += day.uploadBytes || 0;
                acc.download += day.download || 0;
                acc.downloadBytes += day.downloadBytes || 0;
                acc.shareDownload += day.shareDownload || 0;
                return acc;
            }, { upload: 0, uploadBytes: 0, download: 0, downloadBytes: 0, shareDownload: 0 });

            const maxBytes = Math.max(1, ...series.map(day => Math.max(day.uploadBytes || 0, day.downloadBytes || 0)));
            const columns = series.map(day => {
                const up = Math.round(((day.uploadBytes || 0) / maxBytes) * 100);
                const down = Math.round(((day.downloadBytes || 0) / maxBytes) * 100);
                return `<div class="usage-col" title="${day.day}&#10;上传 ${formatSize(day.uploadBytes || 0)}（${day.upload || 0} 次）&#10;下载 ${formatSize(day.downloadBytes || 0)}（${day.download || 0} 次）">
                    <div style="display:flex; align-items:flex-end; gap:2px; height:100%;">
                        <div class="usage-bar up" style="height:${up}%"></div>
                        <div class="usage-bar down" style="height:${down}%"></div>
                    </div>
                </div>`;
            }).join('');

            body.innerHTML = `
                <p class="section-note">最近 14 天：上传 ${totals.upload} 次 / ${formatSize(totals.uploadBytes)}，下载 ${totals.download} 次 / ${formatSize(totals.downloadBytes)}，分享下载 ${totals.shareDownload} 次。</p>
                <div class="usage-legend">
                    <span><i style="background:var(--primary-color);"></i>上传</span>
                    <span><i style="background:var(--success-color);"></i>下载</span>
                </div>
                <div class="usage-chart">${columns}</div>
                <div style="display:flex; justify-content:space-between; font-size:0.75rem; color:#999; margin-top:4px;">
                    <span>${series.length ? series[0].day : ''}</span><span>${series.length ? series[series.length - 1].day : ''}</span>
                </div>`;
        } catch (e) {
            body.innerHTML = `<p style="color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</p>`;
        }
    }

    async function renderAuditLog(body) {
        try {
            const res = await axios.get('/api/user/audit?limit=50');
            if (res.data.disabled) {
                body.innerHTML = `<p class="section-note">${escapeHtml(res.data.message || '操作记录已关闭')}。需要查看请联系管理员在管理面板开启。</p>`;
                return;
            }
            const logs = res.data.logs || [];
            if (logs.length === 0) {
                body.innerHTML = '<p class="section-note">暂无操作记录。</p>';
                return;
            }
            body.innerHTML = `
                <table class="data-table">
                    <thead><tr><th>时间</th><th>操作</th><th>对象</th><th>详情</th><th>IP</th></tr></thead>
                    <tbody>
                        ${logs.map(log => `
                            <tr>
                                <td>${new Date(log.created_at).toLocaleString()}</td>
                                <td>${escapeHtml(log.action)}</td>
                                <td>${escapeHtml(log.target || '-')}</td>
                                <td>${escapeHtml(log.detail || '-')}</td>
                                <td>${escapeHtml(log.ip || '-')}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>`;
        } catch (e) {
            body.innerHTML = `<p style="color:#dc3545;">加载失败: ${escapeHtml(errorMessage(e))}</p>`;
        }
    }

    // ---------- 事件绑定 ----------
    if (starBtn) starBtn.addEventListener('click', toggleStar);
    if (tagsBtn) tagsBtn.addEventListener('click', openTagsModal);
    if (versionsBtn) versionsBtn.addEventListener('click', openVersions);
    if (batchRenameBtn) batchRenameBtn.addEventListener('click', openBatchRename);

    const starredViewBtn = document.getElementById('starredViewBtn');
    if (starredViewBtn) starredViewBtn.addEventListener('click', () => loadVirtualView('starred'));
    const recentViewBtn = document.getElementById('recentViewBtn');
    if (recentViewBtn) recentViewBtn.addEventListener('click', () => loadVirtualView('recent'));
    const tagsViewBtn = document.getElementById('tagsViewBtn');
    if (tagsViewBtn) tagsViewBtn.addEventListener('click', openTagList);

    const bindClose = (buttonId, modalId) => {
        const button = document.getElementById(buttonId);
        if (button) button.addEventListener('click', () => hideModal(modalId));
    };
    bindClose('closeBatchRenameBtn', 'batchRenameModal');
    bindClose('cancelBatchRenameBtn', 'batchRenameModal');
    bindClose('closeVersionsBtn', 'versionsModal');
    bindClose('closeVersionsBtn2', 'versionsModal');
    bindClose('closeTagsBtn', 'tagsModal');
    bindClose('cancelTagsBtn', 'tagsModal');
    bindClose('closeTagListBtn', 'tagListModal');
    bindClose('closeAccountBtn', 'accountModal');

    const batchApplyToolsBtn = document.getElementById('batchApplyToolsBtn');
    if (batchApplyToolsBtn) batchApplyToolsBtn.addEventListener('click', applyBatchTools);
    const confirmBatchRenameBtn = document.getElementById('confirmBatchRenameBtn');
    if (confirmBatchRenameBtn) confirmBatchRenameBtn.addEventListener('click', submitBatchRename);
    const confirmTagsBtn = document.getElementById('confirmTagsBtn');
    if (confirmTagsBtn) confirmTagsBtn.addEventListener('click', saveTags);
    const tagsInput = document.getElementById('tagsInput');
    if (tagsInput) tagsInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveTags(); } });
    const clearVersionsBtn = document.getElementById('clearVersionsBtn');
    if (clearVersionsBtn) clearVersionsBtn.addEventListener('click', clearVersions);

    if (accountBtn) accountBtn.addEventListener('click', () => openAccountModal());
    document.querySelectorAll('#accountTabs .tab-btn').forEach(button => {
        button.addEventListener('click', () => switchAccountTab(button.dataset.tab));
    });

    // 键盘快捷键：Ctrl+A 全选、Delete 删除、F2 重命名、Esc 取消选择
    document.addEventListener('keydown', (e) => {
        const target = e.target;
        const tag = ((target && target.tagName) || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) return;
        if (isAnyModalOpen()) return;

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
            e.preventDefault();
            items.forEach(item => selectedItems.add(getItemId(item)));
            syncSelectionClasses();
            updateContextMenuState(true);
        } else if (e.key === 'Delete') {
            if (selectedItems.size === 0) return;
            e.preventDefault();
            if (isTrashMode) executeDeleteForever();
            else executeSoftDelete();
        } else if (e.key === 'F2') {
            if (selectedItems.size !== 1) return;
            e.preventDefault();
            startRename();
        } else if (e.key === 'Escape') {
            selectedItems.clear();
            syncSelectionClasses();
            updateContextMenuState(false);
            if (contextMenu) contextMenu.style.display = 'none';
        }
    });

    // --- 初始化调用 (放在最后) ---
    const initPath = window.location.pathname.split('/');
    if (initPath[1] === 'view' && initPath[2] && initPath[2] !== 'null') {
        currentFolderId = initPath[2];
    }
    
    // 在用户权限载入前先隐藏受限入口，避免短暂显示后再因 403 失败。
    updatePermissionAwareControls();
    updateViewModeUI();
    loadFolder(currentFolderId);
    updateQuota();

    axios.get('/api/user/me').then(res => {
        currentUserIsAdmin = !!(res.data && res.data.isAdmin);
        currentUserPermissions = res.data?.permissions && typeof res.data.permissions === 'object'
            ? res.data.permissions
            : {};
        updatePermissionAwareControls();
    }).catch(() => {});
});
