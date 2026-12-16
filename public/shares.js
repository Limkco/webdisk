// public/shares.js - 分享链接管理（文件单链接、文件夹多链接，独立统计与撤销）

// 点击链接输入框时全选：事件委托代替内联 onclick（配合 CSP script-src 'self'）
document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-select-on-click]') : null;
    if (el && typeof el.select === 'function') el.select();
});

document.addEventListener('DOMContentLoaded', () => {
    const sharesTable = document.getElementById('sharesTable');
    const sharesTableBody = document.getElementById('sharesTableBody');
    const loadingMessage = document.getElementById('loading-message');
    const qrModal = document.getElementById('qrModal');
    const qrBox = document.getElementById('qrBox');
    const qrLink = document.getElementById('qrLink');

    function escapeHtml(text) {
        return String(text ?? '').replace(/[&<>"']/g, m => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
        })[m]);
    }

    function renderQrSvg(text) {
        try {
            const qr = qrcode(0, 'M');
            qr.addData(text);
            qr.make();
            return qr.createSvgTag({ scalable: true, margin: 2 });
        } catch (e) {
            return '';
        }
    }

    document.getElementById('closeQrBtn').addEventListener('click', () => qrModal.classList.remove('open'));
    qrModal.addEventListener('click', (e) => { if (e.target === qrModal) qrModal.classList.remove('open'); });

    loadShares();

    async function loadShares() {
        try {
            const res = await axios.get('/api/shares');
            const shares = Array.isArray(res.data) ? res.data : (res.data.shares || []);

            if (shares.length === 0) {
                loadingMessage.textContent = '当前没有分享链接。在文件上右键 → “分享” 即可创建。';
                loadingMessage.style.display = 'block';
                sharesTable.style.display = 'none';
                return;
            }

            loadingMessage.style.display = 'none';
            sharesTable.style.display = 'table';
            sharesTableBody.innerHTML = '';

            shares.forEach(item => {
                const tr = document.createElement('tr');
                const shareLink = `${window.location.origin}${item.link}`;

                let expiresText = '<span class="badge badge-ok">永久有效</span>';
                if (item.expired) {
                    expiresText = '<span class="badge badge-expired">已过期</span>';
                } else if (item.expiresAt) {
                    expiresText = escapeHtml(new Date(item.expiresAt).toLocaleString());
                }

                const icon = item.itemType === 'folder'
                    ? '<i class="fas fa-folder" style="color:#fbc02d;"></i>'
                    : '<i class="fas fa-file" style="color:#007bff;"></i>';

                const usage = item.maxDownloads
                    ? `${item.downloadCount || 0} / ${item.maxDownloads}`
                    : `${item.downloadCount || 0} / 不限`;
                // 下载次数已用完：链接还能打开，但已经无法继续下载
                const exhaustedBadge = item.exhausted ? ' <span class="badge badge-expired">已用完</span>' : '';

                tr.innerHTML = `
                    <td>
                        <div style="display:flex; align-items:center; gap:8px;">
                            ${icon}<span>${escapeHtml(item.name || '(已删除)')}</span>
                        </div>
                    </td>
                    <td>
                        <input type="text" class="link-input" value="${escapeHtml(shareLink)}" readonly data-select-on-click>
                        <button class="btn btn-sm copy-btn" data-link="${escapeHtml(shareLink)}"><i class="fas fa-copy"></i> 复制</button>
                    </td>
                    <td>${item.hasPassword ? '<span class="badge"><i class="fas fa-lock"></i> 已设置</span>' : '<span class="muted">公开</span>'}</td>
                    <td>${expiresText}</td>
                    <td><span class="badge"><i class="fas fa-eye"></i> ${item.viewCount || 0}</span> <span class="badge"><i class="fas fa-download"></i> ${escapeHtml(usage)}</span>${exhaustedBadge}</td>
                    <td class="muted">${item.createdAt ? escapeHtml(new Date(item.createdAt).toLocaleString()) : '-'}</td>
                    <td>
                        <button class="btn btn-sm qr-btn" data-link="${escapeHtml(shareLink)}"><i class="fas fa-qrcode"></i> 二维码</button>
                        <button class="btn btn-sm danger-btn cancel-share-btn" data-token="${escapeHtml(item.token)}"><i class="fas fa-times"></i> 撤销</button>
                    </td>`;
                sharesTableBody.appendChild(tr);
            });
        } catch (error) {
            loadingMessage.textContent = '加载失败: ' + (error.response?.data?.message || error.message);
            loadingMessage.style.color = 'red';
            loadingMessage.style.display = 'block';
        }
    }

    // 事件委托处理按钮点击
    sharesTableBody.addEventListener('click', async (e) => {
        const target = e.target.closest('button');
        if (!target) return;

        if (target.classList.contains('copy-btn')) {
            const link = target.dataset.link;
            try {
                await navigator.clipboard.writeText(link);
                const originalHtml = target.innerHTML;
                target.innerHTML = '<i class="fas fa-check"></i> 已复制';
                setTimeout(() => { target.innerHTML = originalHtml; }, 2000);
            } catch (err) {
                alert('复制失败，请手动复制');
            }
            return;
        }

        if (target.classList.contains('qr-btn')) {
            const link = target.dataset.link;
            qrBox.innerHTML = renderQrSvg(link);
            qrLink.textContent = link;
            qrModal.classList.add('open');
            return;
        }

        if (target.classList.contains('cancel-share-btn')) {
            if (!confirm('确定要撤销这条分享链接吗？链接将立即失效。')) return;
            try {
                await axios.post('/api/share/cancel', { token: target.dataset.token });
                loadShares();
            } catch (error) {
                alert('操作失败: ' + (error.response?.data?.message || error.message));
            }
        }
    });
});
