// public/utils.js - 全局工具函数模块

export function getIconClass(item) {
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

export function getItemId(item) { 
    return item.type === 'file' ? `file:${item.message_id}` : `folder:${item.id}`; 
}

export function parseItemId(str) { 
    if (!str) return [null, null];
    const p = str.split(':'); 
    return [p[0], p[1]]; 
}

export function escapeHtml(text) { 
    if (!text) return ''; 
    return text.replace(/[&<>"']/g, m => ({ 
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' 
    })[m]); 
}

export function formatSize(bytes) { 
    if (bytes === 0 || bytes === undefined) return '0 B'; 
    const k = 1024; 
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']; 
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]; 
}

export function getDisplayName(name) {
    return (name === '/' || name === 'root') ? '根目录' : name;
}
