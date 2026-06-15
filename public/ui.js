// public/ui.js - 独立 UI 组件模块

// 1. 任务管理器 (状态栏反馈)
export const TaskManager = {
    timer: null,
    getElements: () => ({
        taskStatusBar: document.getElementById('taskStatusBar'),
        taskIcon: document.getElementById('taskIcon'),
        taskText: document.getElementById('taskText'),
        taskProgress: document.getElementById('taskProgress')
    }),
    show: (text, iconClass = 'fas fa-spinner') => {
        const els = TaskManager.getElements();
        if (TaskManager.timer) clearTimeout(TaskManager.timer);
        if(els.taskStatusBar) els.taskStatusBar.classList.add('active');
        if(els.taskText) els.taskText.textContent = text;
        if(els.taskIcon) { els.taskIcon.className = `task-icon spinning ${iconClass}`; els.taskIcon.classList.add('spinning'); }
        if(els.taskProgress) els.taskProgress.style.width = '0%';
    },
    update: (percent, text) => {
        const els = TaskManager.getElements();
        if(els.taskProgress) els.taskProgress.style.width = percent + '%';
        if(text && els.taskText) els.taskText.textContent = text;
    },
    success: (text = '完成') => {
        const els = TaskManager.getElements();
        if(els.taskText) els.taskText.textContent = text;
        if(els.taskIcon) { els.taskIcon.className = 'task-icon fas fa-check-circle'; els.taskIcon.style.color = '#28a745'; }
        if(els.taskProgress) els.taskProgress.style.width = '100%';
        TaskManager.hide(2000);
    },
    error: (text = '失败') => {
        const els = TaskManager.getElements();
        if(els.taskText) els.taskText.textContent = text;
        if(els.taskIcon) { els.taskIcon.className = 'task-icon fas fa-times-circle'; els.taskIcon.style.color = '#dc3545'; }
        TaskManager.hide(3000);
    },
    hide: (delay = 0) => {
        TaskManager.timer = setTimeout(() => {
            const els = TaskManager.getElements();
            if(els.taskStatusBar) els.taskStatusBar.classList.remove('active');
            setTimeout(() => {
                if(els.taskIcon) { els.taskIcon.style.color = ''; els.taskIcon.classList.remove('spinning'); }
            }, 300);
        }, delay);
    }
};

// 2. 冲突解决弹窗逻辑
let conflictMergeBtn = null;

// 动态注入合并按钮
export function ensureMergeButton() {
    conflictMergeBtn = document.getElementById('conflictMergeBtn');
    if (conflictMergeBtn) return;

    const renameBtn = document.getElementById('conflictRenameBtn');
    if (renameBtn && renameBtn.parentNode) {
        conflictMergeBtn = document.createElement('button');
        conflictMergeBtn.id = 'conflictMergeBtn';
        conflictMergeBtn.className = 'btn full-width'; 
        conflictMergeBtn.style.backgroundColor = '#17a2b8';
        conflictMergeBtn.style.color = 'white';
        conflictMergeBtn.style.border = 'none';
        conflictMergeBtn.style.display = 'none';
        conflictMergeBtn.innerHTML = '<i class="fas fa-code-branch"></i> 合并文件夹 (智能合并内容)';
        renameBtn.parentNode.insertBefore(conflictMergeBtn, renameBtn.nextSibling);
    }
}

export function showConflictModal(message, isFolder = false) {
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
        
        if (applyCheck) applyCheck.checked = false;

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
