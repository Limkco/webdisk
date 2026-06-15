// public/file-operations.js - 核心文件操作模块 (上传、下载、移动)

import { parseItemId, getItemId } from './utils.js';
import { TaskManager, showConflictModal } from './ui.js';

// =================================================================================
// 1. 递归打包下载逻辑
// =================================================================================
export async function downloadItems(selectedList) {
    if (selectedList.length === 1 && selectedList[0].type === 'file') {
        const item = selectedList[0].item;
        TaskManager.show('正在请求下载...', 'fas fa-download');
        setTimeout(() => TaskManager.success('下载已开始'), 1500);
        window.open(`/download/proxy/${item.message_id}`, '_blank');
        return;
    }

    if (!confirm(`即将打包下载 ${selectedList.length} 个项目。\n\n注意：\n1. 文件夹会被递归打包。\n2. 文件过多过大可能会消耗较多浏览器内存。\n\n是否继续？`)) return;

    try {
        TaskManager.show('正在扫描文件结构...', 'fas fa-search');
        const filesToZip = []; 

        async function traverse(targetId, targetType, currentPath, targetName) {
            if (targetType === 'file') {
                filesToZip.push({ path: currentPath + targetName, id: targetId });
            } else {
                const folderPath = currentPath + targetName + '/';
                try {
                    const res = await axios.get(`/api/folder/${targetId}?t=${Date.now()}`);
                    const contents = res.data.contents;
                    for (const f of contents.files) filesToZip.push({ path: folderPath + f.name, id: f.message_id });
                    for (const d of contents.folders) await traverse(d.encrypted_id, 'folder', folderPath, d.name);
                } catch (e) {
                    console.error(`读取文件夹 ${targetName} 失败:`, e);
                }
            }
        }

        for (const itemObj of selectedList) {
            let targetId = itemObj.id;
            if (itemObj.type === 'folder' && itemObj.item.encrypted_id) targetId = itemObj.item.encrypted_id;
            await traverse(targetId, itemObj.type, '', itemObj.item.name);
        }

        if (filesToZip.length === 0) return TaskManager.error('无可下载文件(文件夹可能为空)');

        const zip = new JSZip();
        let downloadedCount = 0;
        const total = filesToZip.length;

        TaskManager.show(`准备下载 ${total} 个文件...`, 'fas fa-file-archive');

        for (let i = 0; i < total; i++) {
            const fileInfo = filesToZip[i];
            TaskManager.show(`[${i+1}/${total}] 下载中: ${fileInfo.path.split('/').pop()}`, 'fas fa-download');
            TaskManager.update(Math.round(((i) / total) * 100));

            try {
                const response = await axios.get(`/download/proxy/${fileInfo.id}`, { responseType: 'blob' });
                zip.file(fileInfo.path, response.data);
                downloadedCount++;
            } catch (e) {
                console.error(`下载文件 ${fileInfo.path} 失败`, e);
                zip.file(fileInfo.path + ".error.txt", "下载失败: " + e.message);
            }
        }

        TaskManager.show('正在打包压缩...', 'fas fa-cog fa-spin');
        const zipContent = await zip.generateAsync({ 
            type: "blob", compression: "DEFLATE", compressionOptions: { level: 5 } 
        }, (metadata) => {
            TaskManager.update(metadata.percent.toFixed(0), `压缩中 ${metadata.percent.toFixed(0)}%`);
        });

        const zipFilename = selectedList.length === 1 ? `${selectedList[0].item.name}.zip` : `batch_download_${Date.now()}.zip`;
        saveAs(zipContent, zipFilename);
        TaskManager.success('打包下载完成');

    } catch (error) {
        console.error(error);
        TaskManager.error('打包失败: ' + error.message);
        alert('打包下载过程中出错，请查看控制台。');
    }
}

// =================================================================================
// 2. 智能移动与合并 (SmartMover)
// =================================================================================
export const SmartMover = {
    globalChoice: null,
    
    async start(selectedItems, targetFolderId, itemsData, callbacks) {
        this.globalChoice = null;
        const queue = [];
        selectedItems.forEach(idStr => {
            const [type, realId] = parseItemId(idStr);
            const item = itemsData.find(i => getItemId(i) === idStr);
            if (item) queue.push({ type, id: realId, encryptedId: item.encrypted_id || null, name: item.name });
        });

        const total = queue.length;
        let processed = 0;

        TaskManager.show(`准备移动 ${total} 个项目...`, 'fas fa-arrows-alt');

        try {
            for (const item of queue) {
                processed++;
                TaskManager.show(`正在移动 [${processed}/${total}]: ${item.name}`);
                await this.recursiveMove(item.type, item.id, item.encryptedId, item.name, targetFolderId);
            }
            TaskManager.success('移动操作完成');
        } catch (e) {
            if (e.message === 'USER_CANCEL') {
                TaskManager.show('用户取消操作', 'fas fa-ban');
                setTimeout(() => TaskManager.hide(), 1500);
            } else {
                console.error(e);
                TaskManager.error(`移动中断: ${e.message}`);
                alert(`移动过程中出错: ${e.message}`);
            }
        } finally {
            if (callbacks.onComplete) callbacks.onComplete();
        }
    },

    async recursiveMove(type, id, encryptedId, name, targetFolderId) {
        let conflictMode = 'rename'; 
        let performAction = true;
        let isMerge = false;

        try {
            const targetRes = await axios.get(`/api/folder/${targetFolderId}?t=${Date.now()}`);
            const targetContents = targetRes.data.contents;
            
            const existingFile = targetContents.files.find(f => f.fileName === name);
            const existingFolder = targetContents.folders.find(f => f.name === name);
            const hasConflict = (type === 'file' && existingFile) || (type === 'folder' && existingFolder);

            if (hasConflict) {
                let userChoice = this.globalChoice;
                if (!userChoice) {
                    const isFolderMergeContext = (type === 'folder' && existingFolder);
                    const msg = `目标位置已存在同名${type === 'folder' ? '文件夹' : '文件'}: "${name}"。`;
                    const result = await showConflictModal(msg, isFolderMergeContext);
                    userChoice = result.choice;
                    if (result.applyToAll) this.globalChoice = userChoice;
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

        if (isMerge && type === 'folder') {
            TaskManager.show(`正在合并文件夹: ${name}...`, 'fas fa-code-branch');
            if (!encryptedId) throw new Error(`无法读取源文件夹 ${name} 的内容 (缺少ID)`);
            
            const sourceRes = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
            const sourceContents = sourceRes.data.contents;

            const targetRes = await axios.get(`/api/folder/${targetFolderId}?t=${Date.now()}`);
            const targetSubFolder = targetRes.data.contents.folders.find(f => f.name === name);
            if (!targetSubFolder) throw new Error(`同步错误: 目标文件夹 ${name} 突然消失`);
            const nextTargetId = targetSubFolder.encrypted_id;

            for (const file of sourceContents.files) {
                await this.recursiveMove('file', file.message_id, null, file.fileName, nextTargetId);
            }
            for (const folder of sourceContents.folders) {
                await this.recursiveMove('folder', folder.id, folder.encrypted_id, folder.name, nextTargetId);
            }

            try {
                const checkRes = await axios.get(`/api/folder/${encryptedId}?t=${Date.now()}`);
                const leftovers = checkRes.data.contents;
                if (leftovers.files.length === 0 && leftovers.folders.length === 0) {
                    await axios.post('/api/delete', { files: [], folders: [id], permanent: false });
                }
            } catch (delErr) { console.warn('合并后清理源文件夹失败:', delErr); }

        } else {
            await axios.post('/api/move', { 
                files: type === 'file' ? [id] : [], folders: type === 'folder' ? [id] : [], 
                targetFolderId: targetFolderId, conflictMode: conflictMode 
            });
        }
    }
};

// =================================================================================
// 3. 上传核心逻辑 (包含文件夹解析与冲突验重)
// =================================================================================
let conflictResolutionState = { applyToAll: false, choice: null };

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
            await axios.post('/api/folder/create', { name: part, parentId: currentId });
            const updatedContents = await getFolderContentsForUpload(currentId);
            const newFolder = updatedContents.folders.find(f => f.name === part);
            if (newFolder) currentId = newFolder.encrypted_id;
            else throw new Error(`无法获取新创建目录 ID: ${part}`);
        }
    }
    return currentId;
}

export async function scanDataTransferItems(items) {
    async function scanEntry(entry, path = '') {
        if (entry.isFile) {
            return new Promise((resolve) => { entry.file((file) => { resolve([{ file: file, path: path }]); }); });
        } else if (entry.isDirectory) {
            const dirReader = entry.createReader();
            const currentPath = path ? `${path}/${entry.name}` : entry.name;
            const readAllEntries = async () => {
                return new Promise((resolve, reject) => {
                    let entries = [];
                    const read = () => { dirReader.readEntries(results => { if (!results.length) resolve(entries); else { entries = entries.concat(results); read(); } }, reject); };
                    read();
                });
            };
            let allEntries = [];
            try { allEntries = await readAllEntries(); } catch (e) {}
            let files = [];
            for (const subEntry of allEntries) files = files.concat(await scanEntry(subEntry, currentPath));
            return files;
        }
        return [];
    }

    const entries = [];
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file') {
            const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : (item.getAsEntry ? item.getAsEntry() : null);
            if (entry) entries.push(entry);
        }
    }

    let files = [];
    for (const entry of entries) files = files.concat(await scanEntry(entry, ''));
    return files;
}

export async function executeUpload(inputItems, targetEncryptedId, rootIdContext, callbacks) {
    if (!inputItems || inputItems.length === 0) return alert('请选择至少一个文件');
    const rootId = targetEncryptedId || rootIdContext;
    let queue = [];
    if (inputItems instanceof FileList) {
        for(let i=0; i<inputItems.length; i++) queue.push({ file: inputItems[i], path: '' });
    } else if (Array.isArray(inputItems)) {
        queue = inputItems;
    }
    if (queue.length === 0) return;

    const uploadModal = document.getElementById('uploadModal');
    const uploadForm = document.getElementById('uploadForm');
    const progressArea = document.getElementById('progressArea');
    const uploadStatusText = document.getElementById('uploadStatusText');
    const progressBar = document.getElementById('progressBar');

    if(uploadModal) uploadModal.style.display = 'none';
    if(uploadForm) uploadForm.style.display = 'block';
    if(progressArea) progressArea.style.display = 'none';
    
    TaskManager.show('准备上传...', 'fas fa-cloud-upload-alt');
    conflictResolutionState.applyToAll = false;
    conflictResolutionState.choice = null;

    const totalBytes = queue.reduce((acc, item) => acc + item.file.size, 0);
    let loadedBytesGlobal = 0;
    let successCount = 0;
    let failCount = 0;
    const pathCache = { '': rootId };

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

            let conflictMode = 'rename'; 
            let shouldUpload = true;

            try {
                const checkRes = await axios.post('/api/file/check', { folderId: targetFolderId, fileName: file.name });
                if (checkRes.data.exists) {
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
                    if (conflictMode === 'cancel') { failCount += (queue.length - i); break; }
                    if (conflictMode === 'skip') shouldUpload = false;
                }
            } catch (checkErr) { console.warn('验重请求失败，将尝试直接重命名上传:', checkErr); }

            if (shouldUpload) {
                const formData = new FormData();
                formData.append('files', file, file.name);
                let currentFileLoaded = 0;
                await axios.post(`/upload?folderId=${targetFolderId || ''}&conflictMode=${conflictMode}`, formData, {
                    headers: { 'Content-Type': 'multipart/form-data' },
                    onUploadProgress: (p) => {
                        const diff = p.loaded - currentFileLoaded;
                        currentFileLoaded = p.loaded;
                        loadedBytesGlobal += diff;
                        if (totalBytes > 0 && progressBar) {
                            const percent = Math.min(100, Math.round((loadedBytesGlobal * 100) / totalBytes));
                            TaskManager.update(percent, statusMsg); 
                        }
                    }
                });
                successCount++;
            }
        } catch (error) { failCount++; }
    }

    let resultMsg = `上传结束。\n成功: ${successCount}\n失败: ${failCount}`;
    if (failCount > 0) alert(resultMsg);
    TaskManager.success('所有文件上传完成');

    setTimeout(() => {
        if(uploadForm) uploadForm.reset();
        if(uploadStatusText) uploadStatusText.textContent = '';
        if (callbacks.onComplete) callbacks.onComplete();
    }, 1000);
}
