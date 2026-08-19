// public/manager.js - 主入口模块 (状态管理、UI渲染、事件绑定)
// [修复] 修复 DOM 节点声明规范与 lockBtn 作用域嵌套异常，确保分享弹窗与生成逻辑独立稳定运行

import { getIconClass, getItemId, parseItemId, escapeHtml, formatSize, getDisplayName } from './utils.js';
import { TaskManager, showConflictModal } from './ui.js';
import { downloadItems, SmartMover, executeUpload, scanDataTransferItems } from './file-operations.js';

document.addEventListener('DOMContentLoaded', () => {
    // =================================================================================
    // 1. 核心状态声明
    // =================================================================================
    let currentFolderId = null;
    let currentPath = [];
    let items = [];
    let selectedItems = new Set();
    let isMultiSelectMode = false;
    let viewMode = localStorage.getItem('viewMode') || 'grid';
    let isTrashMode = false;
    let sortState = { field: 'name', direction: 'asc' };
    const cnCollator = new Intl.Collator('zh-CN', { numeric: true });
    let selectedMoveTargetId = null;
    let pendingUnlockFolderId = null;

    // --- 加载请求控制：防止并发/过期响应互相覆盖 ---
    let folderAbortController = null;
    let folderLoadSeq = 0;
    let trashAbortController = null;
    let trashLoadSeq = 0;

    // --- 性能优化：分片渲染与懒加载状态 ---
    let currentRenderItems = [];
    let currentRenderedCount = 0;
    const RENDER_CHUNK_SIZE = 50;

    // =================================================================================
    // 2. DOM 节点引用
    // =================================================================================
    const itemGrid = document.getElementById('itemGrid');
    const itemListView = document.getElementById('itemListView');
    const itemListBody = document.getElementById('itemListBody');
    const breadcrumb = document.getElementById('breadcrumb');
    const searchInput = document.getElementById('searchInput');
    const searchForm = document.getElementById('searchForm');

    const uploadModal = document.getElementById('uploadModal');
    const folderSelect = document.getElementById('folderSelect');
    const fileInput = document.getElementById('fileInput');
    const folderInput = document.getElementById('folderInput');
    const uploadForm = document.getElementById('uploadForm');
    let uploadStatusText = document.getElementById('uploadStatusText');
    const progressArea = document.getElementById('progressArea');
    if (!uploadStatusText && progressArea) {
        uploadStatusText = document.createElement('div');
        uploadStatusText.id = 'uploadStatusText';
        uploadStatusText.style.textAlign = 'center';
        uploadStatusText.style.fontSize = '12px';
        uploadStatusText.style.marginTop = '5px';
        progressArea.appendChild(uploadStatusText);
    }

    const contextMenu = document.getElementById('contextMenu');
    const viewSwitchBtn = document.getElementById('view-switch-btn');
    const trashBtn = document.getElementById('trashBtn');
    const trashBanner = document.getElementById('trashBanner');

    const moveModal = document.getElementById('moveModal');
    const folderTree = document.getElementById('folderTree');
    const shareModal = document.getElementById('shareModal');
    const previewModal = document.getElementById('previewModal');
    const modalContent = document.getElementById('modalContent');
    const unlockModal = document.getElementById('unlockModal');
    const changePasswordModal = document.getElementById('changePasswordModal');

    // --- 分享功能 DOM 节点补充声明 ---
    const shareBtn = document.getElementById('shareBtn');
    const confirmShareBtn = document.getElementById('confirmShareBtn');
    const closeShareModalBtn = document.getElementById('closeShareModalBtn');
    const cancelShareBtn = document.getElementById('cancelShareBtn');
    const expiresInSelect = document.getElementById('expiresInSelect');
    const customExpiresInput = document.getElementById('customExpiresInput');
    const sharePasswordInput = document.getElementById('sharePasswordInput');
    const shareOptions = document.getElementById('shareOptions');
    const shareResult = document.getElementById('shareResult');
    const shareUrlInput = document.getElementById('shareUrlInput');
    const copyShareUrlBtn = document.getElementById('copyShareUrlBtn');

    // =================================================================================
    // 3. 性能优化：观察者模式 (Intersection Observers)
    // =================================================================================

    const thumbnailObserver = new IntersectionObserver((entries, observer) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                const el = entry.target;
                if (el.dataset.src) {
                    el.src = el.dataset.src;
                    el.removeAttribute('data-src');
                }
                observer.unobserve(el);
            }
        });
    }, { rootMargin: '100px' });

    const scrollObserver = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting) {
            renderNextChunk();
        }
    }, { rootMargin: '300px' });

    function reattachScrollObserver() {
        scrollObserver.disconnect();
        if (currentRenderedCount < currentRenderItems.length) {
            const targetEl = viewMode === 'grid' ? itemGrid.lastElementChild : itemListBody.lastElementChild;
            if (targetEl) scrollObserver.observe(targetEl);
        }
    }

    function isRequestCanceled(error) {
        return (
            error?.code === 'ERR_CANCELED' ||
            error?.name === 'CanceledError' ||
            error?.name === 'AbortError' ||
            (typeof axios !== 'undefined' && axios.isCancel && axios.isCancel(error))
        );
    }

    // =================================================================================
    // 4. 核心渲染与状态更新函数
    // =================================================================================

    const refreshViewCallback = {
        onComplete: () => {
            if (isTrashMode) loadTrash();
            else if (currentFolderId) loadFolder(currentFolderId);
            updateQuota();
        }
    };

    function updateViewModeUI() {
        if (!itemGrid || !itemListView) return;
        if (viewMode === 'grid') {
            itemGrid.style.display = 'grid';
            itemListView.style.display = 'none';
            if (viewSwitchBtn) viewSwitchBtn.innerHTML = '<i class="fas fa-list"></i>';
        } else {
            itemGrid.style.display = 'none';
            itemListView.style.display = 'block';
            if (viewSwitchBtn) viewSwitchBtn.innerHTML = '<i class="fas fa-th-large"></i>';
        }
        reattachScrollObserver();
    }

    async function updateQuota() {
        try {
            const res = await axios.get('/api/user/quota');
            const { max, used } = res.data;
            const quotaUsedEl = document.getElementById('quotaUsed');
            const quotaMaxEl = document.getElementById('quotaMax');
            const quotaBar = document.getElementById('quotaBar');
            if (quotaUsedEl) quotaUsedEl.textContent = formatSize(used);
            if (quotaMaxEl) quotaMaxEl.textContent = max == 0 ? '无限' : formatSize(max);
            if (quotaBar) quotaBar.style.width = max > 0 ? Math.min(100, (used / max) * 100) + '%' : '0%';
        } catch (e) {
            console.error('更新配额失败:', e);
        }
    }

    function renderBreadcrumb() {
        if (isTrashMode || !breadcrumb) return;
        breadcrumb.innerHTML = '';
        const rootLi = document.createElement('a');
        rootLi.href = '#';
        rootLi.innerHTML = '<i class="fas fa-home"></i> 根目录';
        rootLi.onclick = (e) => {
            e.preventDefault();
            if (currentPath.length > 0) loadFolder(currentPath[0].encrypted_id);
        };
        breadcrumb.appendChild(rootLi);

        for (let i = 1; i < currentPath.length; i++) {
            const folder = currentPath[i];
            const sep = document.createElement('span');
            sep.className = 'separator';
            sep.textContent = '/';
            breadcrumb.appendChild(sep);

            const a = document.createElement('a');
            a.textContent = getDisplayName(folder.name);
            if (i === currentPath.length - 1) {
                a.classList.add('active');
            } else {
                a.href = '#';
                a.onclick = (e) => {
                    e.preventDefault();
                    loadFolder(folder.encrypted_id);
                };
            }
            breadcrumb.appendChild(a);
        }
    }

    function applySort() {
        if (!items || items.length === 0) return renderItems([]);
        items.sort((a, b) => {
            let valA, valB;
            if (sortState.field === 'name') {
                return sortState.direction === 'asc'
                    ? cnCollator.compare(a.name || '', b.name || '')
                    : cnCollator.compare(b.name || '', a.name || '');
            } else if (sortState.field === 'size') {
                if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
                valA = a.size || 0;
                valB = b.size || 0;
            } else if (sortState.field === 'date') {
                valA = new Date(a.date || a.deleted_at || 0).getTime();
                valB = new Date(b.date || b.deleted_at || 0).getTime();
            }
            if (valA < valB) return sortState.direction === 'asc' ? -1 : 1;
            if (valA > valB) return sortState.direction === 'asc' ? 1 : -1;
            return 0;
        });
        renderItems(items);
        updateSortIcons();
    }

    function updateSortIcons() {
        document.querySelectorAll('.sortable').forEach(th => {
            const field = th.dataset.sort;
            const icon = th.querySelector('.sort-icon');
            if (!icon) return;
            th.classList.remove('active');
            icon.className = 'fas fa-sort sort-icon';
            if (field === sortState.field) {
                th.classList.add('active');
                icon.className = sortState.direction === 'asc' ? 'fas fa-sort-up sort-icon' : 'fas fa-sort-down sort-icon';
            }
        });
    }

    async function loadFolder(encryptedId) {
        if (!encryptedId && !isTrashMode) {
            window.location.href = '/';
            return;
        }

        isTrashMode = false;
        if (trashBanner) trashBanner.style.display = 'none';
        selectedItems.clear();
        updateContextMenuState(false);

        if (folderAbortController) {
            try { folderAbortController.abort(); } catch (_) {}
        }
        folderAbortController = new AbortController();
        const signal = folderAbortController.signal;
        const seq = ++folderLoadSeq;

        TaskManager.show('正在加载文件夹...', 'fas fa-spinner');

        try {
            const res = await axios.get(`/api/folder/${encodeURIComponent(encryptedId)}?t=${Date.now()}`, {
                signal,
                timeout: 30000
            });

            if (seq !== folderLoadSeq) return;

            const data = res.data;
            if (!data || !data.contents) {
                throw new Error(data?.message || '返回数据格式异常');
            }

            items = [...(data.contents.folders || []), ...(data.contents.files || [])];
            currentPath = data.path || [];

            renderBreadcrumb();
            applySort();

            if (folderSelect) {
                folderSelect.innerHTML = `<option value="${encryptedId}">当前文件夹</option>`;
                const fragment = document.createDocumentFragment();
                (data.contents.folders || []).forEach(item => {
                    const op = document.createElement('option');
                    op.value = item.encrypted_id;
                    op.textContent = getDisplayName(item.name);
                    fragment.appendChild(op);
                });
                folderSelect.appendChild(fragment);
            }

            const newUrl = `/view/${encryptedId}`;
            if (window.location.pathname !== newUrl) {
                window.history.pushState({ id: encryptedId }, '', newUrl);
            }
            currentFolderId = encryptedId;
            if (searchInput) searchInput.value = '';

            TaskManager.hide();
        } catch (error) {
            if (isRequestCanceled(error)) return;
            if (seq !== folderLoadSeq) return;

            TaskManager.hide();

            if (error.response && error.response.status === 403) {
                pendingUnlockFolderId = encryptedId;
                if (unlockModal) {
                    unlockModal.style.display = 'block';
                    const unlockPasswordInput = document.getElementById('unlockPasswordInput');
                    if (unlockPasswordInput) {
                        unlockPasswordInput.value = '';
                        unlockPasswordInput.focus();
                    }
                }
                return;
            }

            console.error(error);
            const msg = error.response?.data?.message || error.message || '未知错误';
            const status = error.response?.status;

            if (status === 400 || status === 404 || (typeof msg === 'string' && msg.includes('无效'))) {
                window.location.href = '/';
                return;
            }

            if (itemGrid) {
                itemGrid.innerHTML = `<div class="error-msg" style="text-align:center; padding:20px; color:#dc3545;">
                    加载失败: ${escapeHtml(String(msg))}
                    <br><button class="btn primary-btn" style="margin-top:12px;" id="retryLoadBtn">重试</button>
                </div>`;
                const retryBtn = document.getElementById('retryLoadBtn');
                if (retryBtn) {
                    retryBtn.onclick = () => loadFolder(encryptedId);
                }
            }
            if (itemListBody) {
                itemListBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:20px; color:#dc3545;">加载失败: ${escapeHtml(String(msg))}</td></tr>`;
            }
        }
    }

    async function loadTrash() {
        if (folderAbortController) {
            try { folderAbortController.abort(); } catch (_) {}
            folderLoadSeq++;
        }
        if (trashAbortController) {
            try { trashAbortController.abort(); } catch (_) {}
        }
        trashAbortController = new AbortController();
        const signal = trashAbortController.signal;
        const seq = ++trashLoadSeq;

        isTrashMode = true;
        currentFolderId = null;
        selectedItems.clear();
        updateContextMenuState(false);
        if (trashBanner) trashBanner.style.display = 'flex';
        if (breadcrumb) {
            breadcrumb.innerHTML = `<span><i class="fas fa-trash-restore"></i> 回收站</span><a href="#" id="exitTrashLink" style="margin-left:15px; font-size:0.9rem; color:#007bff; text-decoration:none; cursor:pointer;"><i class="fas fa-sign-out-alt"></i> 退出回收站</a>`;
        }
        setTimeout(() => {
            const exitLink = document.getElementById('exitTrashLink');
            if (exitLink) exitLink.onclick = (e) => { e.preventDefault(); window.location.href = '/'; };
        }, 0);

        TaskManager.show('正在加载回收站...', 'fas fa-spinner');
        try {
            const res = await axios.get('/api/trash', { signal, timeout: 30000 });
            if (seq !== trashLoadSeq) return;
            items = [...(res.data.folders || []), ...(res.data.files || [])];
            renderItems(items);
            TaskManager.hide();
        } catch (e) {
            if (isRequestCanceled(e)) return;
            if (seq !== trashLoadSeq) return;
            TaskManager.hide();
            alert('加载回收站失败: ' + (e.response?.data?.message || e.message));
        }
    }
    function renderItems(itemsToRender) {
        currentRenderItems = itemsToRender;
        currentRenderedCount = 0;

        if (itemGrid) itemGrid.innerHTML = '';
        if (itemListBody) itemListBody.innerHTML = '';

        scrollObserver.disconnect();
        thumbnailObserver.disconnect();

        if (itemsToRender.length === 0) {
            if (itemGrid) {
                itemGrid.innerHTML = '<div class="empty-folder" style="text-align:center; padding:50px; color:#999;"><i class="fas fa-folder-open" style="font-size:48px; margin-bottom:10px;"></i><p>此位置为空</p></div>';
            }
            if (itemListBody) {
                itemListBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:20px; color:#999;">为空</td></tr>`;
            }
            return;
        }

        renderNextChunk();
    }

    function renderNextChunk() {
        const fragmentGrid = document.createDocumentFragment();
        const fragmentList = document.createDocumentFragment();
        const end = Math.min(currentRenderedCount + RENDER_CHUNK_SIZE, currentRenderItems.length);

        for (let i = currentRenderedCount; i < end; i++) {
            const item = currentRenderItems[i];
            fragmentGrid.appendChild(createGridItem(item));
            fragmentList.appendChild(createListItem(item));
        }

        if (itemGrid) itemGrid.appendChild(fragmentGrid);
        if (itemListBody) itemListBody.appendChild(fragmentList);

        currentRenderedCount = end;
        reattachScrollObserver();
    }

    function createGridItem(item) {
        const div = document.createElement('div');
        div.className = 'grid-item item-card';
        if (isTrashMode) div.classList.add('deleted');
        div.dataset.id = getItemId(item);

        div.onclick = (e) => handleItemClick(e, item, div);
        div.oncontextmenu = (e) => handleContextMenu(e, item);
        div.ondblclick = () => handleItemDblClick(item);

        const iconClass = getIconClass(item);
        const iconColor = item.type === 'folder' ? '#fbc02d' : '#007bff';
        let iconContent = `<i class="${iconClass}" style="color: ${iconColor};"></i>`;

        if (!isTrashMode && item.type === 'file' && item.mimetype) {
            const thumbUrl = `/api/thumbnail/${item.message_id}`;
            if (item.mimetype.startsWith('image/')) {
                iconContent = `<img data-src="${thumbUrl}" class="lazy-media" alt="${escapeHtml(item.name)}" style="width:100%; height:100%; object-fit: cover; border-radius: 4px;" onerror="this.onerror=null; this.parentNode.innerHTML='<i class=\\'${iconClass}\\' style=\\'color: ${iconColor};\\'></i>'">`;
            } else if (item.mimetype.startsWith('video/')) {
                iconContent = `<video data-src="${thumbUrl}#t=0.1" class="lazy-media" preload="none" muted style="width:100%; height:100%; object-fit: cover; border-radius: 4px;" onloadeddata="this.pause()" onerror="this.onerror=null; this.parentNode.innerHTML='<i class=\\'${iconClass}\\' style=\\'color: ${iconColor};\\'></i>'"></video>`;
            }
        }

        div.innerHTML = `<div class="item-icon">${iconContent}${item.is_locked ? '<i class="fas fa-lock lock-badge"></i>' : ''}</div><div class="item-info"><h5 title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h5></div>${isMultiSelectMode ? '<div class="select-checkbox"><i class="fas fa-check"></i></div>' : ''}`;

        const lazyMedia = div.querySelector('.lazy-media');
        if (lazyMedia) thumbnailObserver.observe(lazyMedia);

        if (selectedItems.has(getItemId(item))) div.classList.add('selected');
        return div;
    }

    function createListItem(item) {
        const tr = document.createElement('tr');
        tr.className = 'list-row list-item';
        if (isTrashMode) tr.classList.add('deleted');
        tr.dataset.id = getItemId(item);

        tr.onclick = (e) => handleItemClick(e, item, tr);
        tr.oncontextmenu = (e) => handleContextMenu(e, item);
        tr.ondblclick = () => handleItemDblClick(item);

        const iconClass = getIconClass(item);
        const dateStr = item.date ? new Date(item.date).toLocaleString() : (item.deleted_at ? new Date(item.deleted_at).toLocaleString() : '-');
        const sizeStr = item.size !== undefined ? formatSize(item.size) : '-';

        tr.innerHTML = `<td><div class="list-icon"><i class="${iconClass}" style="color: ${item.type === 'folder' ? '#fbc02d' : '#555'}"></i></div></td><td><div class="list-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div></td><td>${sizeStr}</td><td>${dateStr}</td>`;
        if (selectedItems.has(getItemId(item))) tr.classList.add('selected');
        return tr;
    }

    function handleItemClick(e, item, el) {
        const id = getItemId(item);
        if (e.ctrlKey || isMultiSelectMode) {
            if (selectedItems.has(id)) {
                selectedItems.delete(id);
                el.classList.remove('selected');
            } else {
                selectedItems.add(id);
                el.classList.add('selected');
            }
        } else {
            document.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
            selectedItems.clear();
            selectedItems.add(id);
            el.classList.add('selected');
        }
        updateContextMenuState(true);
    }

    function handleItemDblClick(item) {
        if (isTrashMode) return;
        if (item.type === 'folder') {
            loadFolder(item.encrypted_id);
        } else {
            TaskManager.show('正在请求下载...', 'fas fa-download');
            setTimeout(() => TaskManager.success('下载已开始'), 2000);
            const ext = item.name ? item.name.split('.').pop().toLowerCase() : '';
            if (['txt', 'md', 'js', 'html', 'css', 'json', 'xml', 'py', 'java', 'c', 'cpp', 'h', 'log', 'ini', 'conf'].includes(ext)) {
                window.open(`/editor.html?id=${item.message_id}&name=${encodeURIComponent(item.name)}`, '_blank');
            } else {
                window.open(`/download/proxy/${item.message_id}`, '_blank');
            }
        }
    }

    function showContextMenu(x, y) {
        if (!contextMenu) return;

        contextMenu.style.display = 'flex';
        contextMenu.style.left = '0px';
        contextMenu.style.top = '0px';
        contextMenu.style.visibility = 'hidden';
        contextMenu.style.maxHeight = '';
        contextMenu.style.overflowY = '';

        const menuWidth = contextMenu.offsetWidth || 200;
        const menuHeight = contextMenu.offsetHeight || (isTrashMode ? 80 : 350);

        if (x + menuWidth > window.innerWidth) {
            x = window.innerWidth - menuWidth - 8;
        }
        x = Math.max(8, x);

        if (y + menuHeight > window.innerHeight) {
            y = y - menuHeight;
            if (y < 8) y = 8;
            if (menuHeight > window.innerHeight - 16) {
                contextMenu.style.maxHeight = (window.innerHeight - 16) + 'px';
                contextMenu.style.overflowY = 'auto';
            }
        }

        contextMenu.style.left = x + 'px';
        contextMenu.style.top = y + 'px';
        contextMenu.style.visibility = 'visible';

        setTimeout(() => {
            document.addEventListener('click', () => {
                contextMenu.style.display = 'none';
            }, { once: true });
        }, 50);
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
            if (gridEl) gridEl.classList.add('selected');
            const listEl = document.querySelector(`.list-row[data-id="${id}"]`);
            if (listEl) listEl.classList.add('selected');
        }
        updateContextMenuState(true);
        showContextMenu(e.clientX, e.clientY);
    }

    function updateContextMenuState(hasSelection) {
        const count = selectedItems.size;
        const isSingle = count === 1;
        let firstType = null;
        if (isSingle) [firstType] = parseItemId(Array.from(selectedItems)[0]);

        const globalActions = document.querySelectorAll('.global-action');
        const itemActions = document.querySelectorAll('.item-action');

        if (isTrashMode) {
            globalActions.forEach(el => el.style.display = 'none');
            itemActions.forEach(el => {
                if (el.id === 'deleteBtn') {
                    el.style.display = hasSelection ? 'flex' : 'none';
                    el.innerHTML = '<i class="fas fa-trash-restore"></i> 还原';
                } else {
                    el.style.display = 'none';
                }
            });
            return;
        }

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

    // =================================================================================
    // 5. 事件监听与绑定
    // =================================================================================

    if (viewSwitchBtn) {
        viewSwitchBtn.addEventListener('click', () => {
            viewMode = viewMode === 'grid' ? 'list' : 'grid';
            localStorage.setItem('viewMode', viewMode);
            updateViewModeUI();
        });
    }
    if (trashBtn) trashBtn.addEventListener('click', loadTrash);
    if (document.getElementById('logoutBtn')) {
        document.getElementById('logoutBtn').addEventListener('click', () => window.location.href = '/logout');
    }

    document.querySelectorAll('.sortable').forEach(th => th.addEventListener('click', () => {
        const field = th.dataset.sort;
        if (sortState.field === field) sortState.direction = sortState.direction === 'asc' ? 'desc' : 'asc';
        else {
            sortState.field = field;
            sortState.direction = 'asc';
        }
        applySort();
    }));

    if (document.getElementById('multiSelectToggleBtn')) {
        document.getElementById('multiSelectToggleBtn').addEventListener('click', (e) => {
            isMultiSelectMode = !isMultiSelectMode;
            document.body.classList.toggle('selection-mode-active', isMultiSelectMode);
            e.currentTarget.classList.toggle('active', isMultiSelectMode);
            renderItems(items);
            if (contextMenu) contextMenu.style.display = 'none';
        });
    }

    if (document.getElementById('selectAllBtn')) {
        document.getElementById('selectAllBtn').addEventListener('click', () => {
            if (selectedItems.size === items.length) {
                selectedItems.clear();
                document.querySelectorAll('.selected').forEach(el => el.classList.remove('selected'));
            } else {
                items.forEach(item => selectedItems.add(getItemId(item)));
                document.querySelectorAll('.item-card, .list-item').forEach(el => el.classList.add('selected'));
            }
            updateContextMenuState(true);
            if (contextMenu) contextMenu.style.display = 'none';
        });
    }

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

    window.addEventListener('popstate', (e) => {
        const id = e.state?.id || (() => {
            const parts = window.location.pathname.split('/');
            return (parts[1] === 'view' && parts[2]) ? parts[2] : null;
        })();
        if (id) loadFolder(id);
        else window.location.href = '/';
    });

    if (searchForm) {
        searchForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const q = searchInput.value.trim();
            if (!q) return loadFolder(currentFolderId);
            try {
                const res = await axios.get(`/api/search?q=${encodeURIComponent(q)}`, { timeout: 30000 });
                items = [...(res.data.folders || []), ...(res.data.files || [])];
                renderItems(items);
                if (breadcrumb) {
                    breadcrumb.innerHTML = '<span><i class="fas fa-search"></i> 搜索结果</span><a href="#" id="exitSearchLink" style="margin-left:10px;">退出搜索</a>';
                    const exit = document.getElementById('exitSearchLink');
                    if (exit) exit.onclick = (ev) => { ev.preventDefault(); if (currentFolderId) loadFolder(currentFolderId); else window.location.href = '/'; };
                }
            } catch (err) {
                alert('搜索失败: ' + (err.response?.data?.message || err.message));
            }
        });
    }

    if (document.getElementById('showUploadModalBtn')) {
        document.getElementById('showUploadModalBtn').addEventListener('click', () => {
            if (uploadModal) uploadModal.style.display = 'block';
            if (uploadForm) uploadForm.style.display = 'block';
            if (progressArea) progressArea.style.display = 'none';
        });
    }
    if (document.getElementById('closeUploadModalBtn')) {
        document.getElementById('closeUploadModalBtn').addEventListener('click', () => {
            if (uploadModal) uploadModal.style.display = 'none';
        });
    }
    if (uploadForm) {
        uploadForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            let allItems = [];
            if (fileInput.files.length > 0) {
                allItems = allItems.concat(Array.from(fileInput.files).map(f => ({ file: f, path: '' })));
            }
            if (folderInput.files.length > 0) {
                allItems = allItems.concat(Array.from(folderInput.files).map(f => {
                    const parts = f.webkitRelativePath.split('/');
                    parts.pop();
                    return { file: f, path: parts.join('/') };
                }));
            }
            const targetId = folderSelect ? folderSelect.value : currentFolderId;
            await executeUpload(allItems, targetId, currentFolderId, refreshViewCallback);
        });
    }

    let dragCounter = 0;
    const dropZoneOverlay = document.getElementById('dropZoneOverlay');
    window.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragCounter++;
        if (dropZoneOverlay) dropZoneOverlay.style.display = 'flex';
    });
    window.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragCounter--;
        if (dragCounter === 0 && dropZoneOverlay) dropZoneOverlay.style.display = 'none';
    });
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragCounter = 0;
        if (dropZoneOverlay) dropZoneOverlay.style.display = 'none';
        const dataItems = e.dataTransfer.items;
        if (dataItems && dataItems.length > 0) {
            const files = await scanDataTransferItems(dataItems);
            if (files.length > 0) await executeUpload(files, null, currentFolderId, refreshViewCallback);
        } else if (e.dataTransfer.files.length > 0) {
            const list = Array.from(e.dataTransfer.files).map(f => ({ file: f, path: '' }));
            await executeUpload(list, null, currentFolderId, refreshViewCallback);
        }
    });

    const getSingleSelectedItem = () => items.find(i => getItemId(i) === Array.from(selectedItems)[0]);

    if (document.getElementById('ctxCreateFolderBtn')) {
        document.getElementById('ctxCreateFolderBtn').addEventListener('click', async () => {
            const name = prompt('请输入新文件夹名称:');
            if (name && name.trim()) {
                try {
                    await axios.post('/api/folder/create', { name: name.trim(), parentId: currentFolderId });
                    loadFolder(currentFolderId);
                } catch (error) {
                    alert('创建失败');
                }
            }
        });
    }

    if (document.getElementById('ctxCreateFileBtn')) {
        document.getElementById('ctxCreateFileBtn').addEventListener('click', async () => {
            const filename = prompt('请输入文件名 (例如: note.txt):', 'new_file.txt');
            if (!filename || !filename.trim()) return;
            const fileObj = { file: new File([''], filename.trim(), { type: 'text/plain' }), path: '' };
            await executeUpload([fileObj], null, currentFolderId, refreshViewCallback);
        });
    }

    if (document.getElementById('renameBtn')) {
        document.getElementById('renameBtn').addEventListener('click', async () => {
            if (selectedItems.size !== 1) return;
            const idStr = Array.from(selectedItems)[0];
            const [type, id] = parseItemId(idStr);
            const item = getSingleSelectedItem();
            if (!item) return;
            const newName = prompt('重命名:', item.name);
            if (newName && newName !== item.name) {
                try {
                    await axios.post('/api/rename', { type, id, name: newName });
                    loadFolder(currentFolderId);
                } catch (error) {
                    alert('重命名失败');
                }
            }
        });
    }

    if (document.getElementById('deleteBtn')) {
        document.getElementById('deleteBtn').addEventListener('click', async () => {
            if (selectedItems.size === 0) return;
            if (isTrashMode) {
                const restoreBtn = document.getElementById('restoreBtn');
                if (restoreBtn) {
                    restoreBtn.click();
                }
                return;
            }

            const files = [];
            const folders = [];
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
    }

    if (document.getElementById('downloadBtn')) {
        document.getElementById('downloadBtn').addEventListener('click', () => {
            if (selectedItems.size === 0) return;
            const selectedList = [];
            selectedItems.forEach(idStr => {
                const [type, id] = parseItemId(idStr);
                const item = items.find(i => getItemId(i) === idStr);
                if (item) selectedList.push({ type, id, item });
            });
            downloadItems(selectedList);
        });
    }

    if (document.getElementById('moveBtn')) {
        document.getElementById('moveBtn').addEventListener('click', async () => {
            if (selectedItems.size === 0) return;
            selectedMoveTargetId = null;
            document.getElementById('confirmMoveBtn').disabled = true;
            moveModal.style.display = 'block';
            if (folderTree) folderTree.innerHTML = '<div style="padding:10px;color:#666;">加载中...</div>';

            try {
                const res = await axios.get('/api/folders');
                const movingFolderIds = new Set();
                selectedItems.forEach(idStr => {
                    const [type, id] = parseItemId(idStr);
                    if (type === 'folder') movingFolderIds.add(id);
                });

                const map = {};
                let root = null;
                res.data.forEach(f => { f.children = []; map[f.id] = f; });
                res.data.forEach(f => {
                    if (f.parent_id && map[f.parent_id]) map[f.parent_id].children.push(f);
                    else if (!root) root = f;
                });
                if (!root && res.data.length > 0) root = res.data[0];

                folderTree.innerHTML = '';

                const createNode = (folder) => {
                    const container = document.createElement('div');
                    const itemDiv = document.createElement('div');
                    itemDiv.className = 'folder-item';
                    const isSelf = movingFolderIds.has(String(folder.id)) || movingFolderIds.has(folder.id);
                    if (isSelf) {
                        itemDiv.style.color = '#999';
                        itemDiv.style.cursor = 'not-allowed';
                        itemDiv.innerHTML = `<i class="fas fa-folder" style="margin-right:5px;"></i> ${escapeHtml(getDisplayName(folder.name))} (当前)`;
                    } else {
                        itemDiv.innerHTML = `<i class="fas fa-folder" style="margin-right:5px;"></i> ${escapeHtml(getDisplayName(folder.name))}`;
                        itemDiv.onclick = () => {
                            document.querySelectorAll('.folder-item').forEach(el => el.classList.remove('selected'));
                            itemDiv.classList.add('selected');
                            selectedMoveTargetId = folder.encrypted_id;
                            document.getElementById('confirmMoveBtn').disabled = false;
                        };
                    }
                    container.appendChild(itemDiv);
                    if (folder.children && folder.children.length > 0) {
                        const childrenContainer = document.createElement('div');
                        childrenContainer.style.paddingLeft = '20px';
                        folder.children.forEach(child => childrenContainer.appendChild(createNode(child)));
                        container.appendChild(childrenContainer);
                    }
                    return container;
                };
                if (root) folderTree.appendChild(createNode(root));
            } catch (e) {
                folderTree.innerHTML = `<div style="color:red;padding:10px;">加载失败: ${escapeHtml(e.message)}</div>`;
            }
        });
    }

    if (document.getElementById('cancelMoveBtn')) {
        document.getElementById('cancelMoveBtn').addEventListener('click', () => {
            moveModal.style.display = 'none';
        });
    }
    if (document.getElementById('confirmMoveBtn')) {
        document.getElementById('confirmMoveBtn').addEventListener('click', async (e) => {
            if (!selectedMoveTargetId) return;
            e.target.disabled = true;
            e.target.textContent = '处理中...';
            await SmartMover.start(selectedItems, selectedMoveTargetId, items, refreshViewCallback);
            moveModal.style.display = 'none';
            e.target.textContent = '确定移动';
        });
    }

    const extList = ['txt', 'md', 'js', 'html', 'css', 'json', 'xml', 'py', 'java', 'c', 'cpp', 'h', 'log', 'ini', 'conf'];
    if (document.getElementById('editBtn')) {
        document.getElementById('editBtn').addEventListener('click', () => {
            if (selectedItems.size !== 1) return;
            const item = getSingleSelectedItem();
            if (item && item.type === 'file' && extList.includes(item.name.split('.').pop().toLowerCase())) {
                window.open(`/editor.html?id=${item.message_id}&name=${encodeURIComponent(item.name)}`, '_blank');
            }
        });
    }

    if (document.getElementById('previewBtn')) {
        document.getElementById('previewBtn').addEventListener('click', async () => {
            if (selectedItems.size !== 1) return;
            const item = getSingleSelectedItem();
            if (!item || item.type !== 'file') return;
            const ext = item.name.split('.').pop().toLowerCase();
            const downloadUrl = `/download/proxy/${parseItemId(Array.from(selectedItems)[0])[1]}`;

            TaskManager.show('正在加载预览...', 'fas fa-eye');
            let content = '';
            if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
                content = `<img src="${downloadUrl}" style="max-width:100%; max-height:80vh;">`;
            } else if (['mp4', 'webm'].includes(ext)) {
                content = `<video src="${downloadUrl}" controls style="max-width:100%; max-height:80vh;"></video>`;
            } else if (['mp3', 'wav', 'ogg', 'flac'].includes(ext)) {
                content = `<audio src="${downloadUrl}" controls></audio>`;
            } else if (extList.includes(ext)) {
                try {
                    if (modalContent) modalContent.innerHTML = '<p>正在加载...</p>';
                    if (previewModal) previewModal.style.display = 'flex';
                    const res = await axios.get(downloadUrl, { responseType: 'text', timeout: 30000 });
                    content = `<pre>${escapeHtml(res.data)}</pre>`;
                } catch (e) {
                    content = `<p style="color:red">无法预览</p>`;
                }
            } else {
                content = `<div class="no-preview"><p>不支持预览</p><a href="${downloadUrl}" class="btn primary-btn">下载文件</a></div>`;
            }

            TaskManager.success('预览就绪');
            if (modalContent) modalContent.innerHTML = content;
            if (previewModal) previewModal.style.display = 'flex';
        });
    }
    const closePreviewBtn = document.querySelector('#previewModal .close-button');
    if (closePreviewBtn) closePreviewBtn.onclick = () => { previewModal.style.display = 'none'; };

    if (document.getElementById('lockBtn')) {
        document.getElementById('lockBtn').addEventListener('click', async () => {
            if (selectedItems.size !== 1) return;
            const item = getSingleSelectedItem();
            if (!item || item.type !== 'folder') return;

            let oldPassword = '', newPassword = '';
            if (item.is_locked) {
                oldPassword = prompt('该文件夹已加密，请先输入原密码:');
                if (oldPassword === null) return;
                newPassword = prompt('输入新密码可修改，留空并确定将移除密码:');
                if (newPassword === null) return;
            } else {
                newPassword = prompt('设置文件夹密码:');
                if (newPassword === null) return;
            }
            try {
                await axios.post('/api/folder/lock', { folderId: item.encrypted_id, password: newPassword, oldPassword });
                alert('操作成功。');
                loadFolder(currentFolderId);
            } catch (e) {
                alert('操作失败: ' + (e.response?.data?.message || e.message));
            }
        });
    } // [修复] 此处加回缺失的闭合括号，解除对后文分享逻辑的包含控制

    // =================================================================================
    // 6. 分享弹窗控制与生成逻辑（标准独立平级绑定）
    // =================================================================================

    if (shareBtn) {
        shareBtn.addEventListener('click', () => {
            if (selectedItems.size !== 1) {
                return alert('一次只能分享一个项目');
            }
            if (shareModal) shareModal.style.display = 'block';
            if (shareOptions) shareOptions.style.display = 'block';
            if (shareResult) shareResult.style.display = 'none';
            if (sharePasswordInput) sharePasswordInput.value = '';
            if (expiresInSelect) expiresInSelect.value = '24h';
            if (customExpiresInput) customExpiresInput.style.display = 'none';
        });
    }

    if (closeShareModalBtn) {
        closeShareModalBtn.addEventListener('click', () => {
            if (shareModal) shareModal.style.display = 'none';
        });
    }

    if (cancelShareBtn) {
        cancelShareBtn.addEventListener('click', () => {
            if (shareModal) shareModal.style.display = 'none';
        });
    }

    window.addEventListener('click', (e) => {
        if (shareModal && e.target === shareModal) {
            shareModal.style.display = 'none';
        }
    });

    if (expiresInSelect) {
        expiresInSelect.addEventListener('change', () => {
            if (customExpiresInput) {
                if (expiresInSelect.value === 'custom') {
                    customExpiresInput.style.display = 'block';
                } else {
                    customExpiresInput.style.display = 'none';
                }
            }
        });
    }

    if (confirmShareBtn) {
        confirmShareBtn.addEventListener('click', async () => {
            if (selectedItems.size !== 1) {
                alert('请选择一个要分享的项目');
                return;
            }

            const idStr = Array.from(selectedItems)[0];
            const [type, id] = parseItemId(idStr);

            let expiresIn = expiresInSelect ? expiresInSelect.value : '24h';
            if (expiresIn === 'custom') {
                const customVal = customExpiresInput ? customExpiresInput.value.trim() : '';
                if (!customVal || isNaN(customVal) || Number(customVal) <= 0) {
                    alert('请输入有效的自定义过期小时数');
                    return;
                }
                expiresIn = `${customVal}h`;
            }

            const password = sharePasswordInput ? sharePasswordInput.value.trim() : '';

            try {
                TaskManager.show('正在生成分享链接...', 'fas fa-share-alt');

                const response = await axios.post('/api/share/create', {
                    type: type,
                    targetId: id,
                    expiresIn: expiresIn,
                    password: password
                });

                if (response.data && response.data.shareUrl) {
                    if (shareOptions) shareOptions.style.display = 'none';
                    if (shareResult) shareResult.style.display = 'block';
                    if (shareUrlInput) {
                        shareUrlInput.value = response.data.shareUrl;
                    }
                    TaskManager.success('分享链接已生成');
                } else {
                    TaskManager.error('生成失败');
                    alert('生成分享链接失败：服务端未返回有效链接');
                }
            } catch (error) {
                console.error('生成分享链接异常:', error);
                TaskManager.error('生成失败');
                alert('生成分享链接失败: ' + (error.response?.data?.message || error.message));
            }
        });
    }

    if (copyShareUrlBtn) {
        copyShareUrlBtn.addEventListener('click', () => {
            if (shareUrlInput && shareUrlInput.value) {
                shareUrlInput.select();
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(shareUrlInput.value).then(() => {
                        alert('链接已成功复制到剪贴板！');
                    }).catch(() => {
                        document.execCommand('copy');
                        alert('链接已复制！');
                    });
                } else {
                    document.execCommand('copy');
                    alert('链接已复制！');
                }
            }
        });
    }

    // =================================================================================
    // 7. 回收站与解锁控制逻辑
    // =================================================================================

    if (document.getElementById('emptyTrashBtn')) {
        document.getElementById('emptyTrashBtn').addEventListener('click', async () => {
            if (!confirm('确定要清空回收站吗？')) return;
            try {
                TaskManager.show('正在清空...');
                await axios.post('/api/trash/empty');
                TaskManager.success('已清空');
                loadTrash();
                updateQuota();
            } catch (e) {
                alert('失败');
            }
        });
    }
    if (document.getElementById('restoreBtn')) {
        document.getElementById('restoreBtn').addEventListener('click', async () => {
            if (selectedItems.size === 0) {
                alert('请先选择要还原的项目。');
                return;
            }

            const files = [];
            const folders = [];
            selectedItems.forEach(id => {
                const [type, realId] = parseItemId(id);
                if (type === 'file') files.push(realId);
                else folders.push(realId);
            });

            try {
                TaskManager.show('正在还原...', 'fas fa-trash-restore');
                await axios.post('/api/trash/restore', { files, folders });
                selectedItems.clear();
                loadTrash();
                updateQuota();
                TaskManager.success('还原成功');
            } catch (e) {
                TaskManager.error('还原失败');
                alert('还原失败: ' + (e.response?.data?.message || e.message));
            }
        });
    }
    if (document.getElementById('deleteForeverBtn')) {
        document.getElementById('deleteForeverBtn').addEventListener('click', async () => {
            if (selectedItems.size === 0) return;
            if (!confirm('确定要永久删除吗？此操作无法撤销！')) return;
            const files = [];
            const folders = [];
            selectedItems.forEach(id => {
                const [type, realId] = parseItemId(id);
                if (type === 'file') files.push(realId);
                else folders.push(realId);
            });
            try {
                TaskManager.show('正在删除...');
                await axios.post('/api/delete', { files, folders, permanent: true });
                selectedItems.clear();
                loadTrash();
                updateQuota();
                TaskManager.success('已删除');
            } catch (e) {
                alert('操作失败');
            }
        });
    }

    const unlockForm = document.getElementById('unlockForm');
    if (unlockForm) {
        unlockForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const passwordInput = document.getElementById('unlockPasswordInput');
            if (!passwordInput || !pendingUnlockFolderId) return;

            try {
                TaskManager.show('正在验证密码...', 'fas fa-key');

                const res = await axios.post('/api/folder/auth', {
                    folderId: pendingUnlockFolderId,
                    password: passwordInput.value
                });

                if (res.data && res.data.success) {
                    TaskManager.success('解锁成功');
                    const targetId = pendingUnlockFolderId;

                    try {
                        await axios.get(`/api/folder/${encodeURIComponent(targetId)}?t=${Date.now()}`, { timeout: 30000 });
                        if (unlockModal) unlockModal.style.display = 'none';
                        pendingUnlockFolderId = null;
                        loadFolder(targetId);
                    } catch (err) {
                        const msg = err.response?.data?.message || '授权成功但读取被拦截。请检查浏览器隐私模式或 HTTPS 状态。';
                        TaskManager.error(msg);
                        alert(msg);
                        passwordInput.value = '';
                        passwordInput.focus();
                    }
                } else {
                    throw new Error(res.data.message || '密码错误');
                }
            } catch (error) {
                const msg = error.response?.data?.message || error.message || '解密失败';
                TaskManager.error(msg);
                alert(msg);
                passwordInput.value = '';
                passwordInput.focus();
            }
        });
    }

    const cancelUnlockBtn = document.getElementById('cancelUnlockBtn');
    const closeUnlockBtn = document.querySelector('#unlockModal .close-button');

    const handleUnlockCancel = (e) => {
        if (e) e.preventDefault();
        if (unlockModal) unlockModal.style.display = 'none';
        pendingUnlockFolderId = null;
        if (currentFolderId) {
            loadFolder(currentFolderId);
        } else {
            window.location.href = '/';
        }
    };

    if (cancelUnlockBtn) cancelUnlockBtn.addEventListener('click', handleUnlockCancel);
    if (closeUnlockBtn) closeUnlockBtn.addEventListener('click', handleUnlockCancel);

    // --- 初始化 ---
    const initPath = window.location.pathname.split('/');
    if (initPath[1] === 'view' && initPath[2] && initPath[2] !== 'null') {
        currentFolderId = initPath[2];
    }
    updateViewModeUI();
    if (currentFolderId) {
        loadFolder(currentFolderId);
    } else {
        window.location.href = '/';
        return;
    }
    updateQuota();
});
