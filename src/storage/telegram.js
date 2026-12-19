const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;   // Bot API 上限
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // getFile 上限

function compactHeaders(headers) {
    const out = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value !== null && value !== undefined && value !== '') out[key] = String(value);
    }
    return out;
}

export class TelegramStorage {
    constructor(config) {
        this.botToken = config.botToken;
        this.chatId = config.chatId;
        this.apiUrl = 'https://api.telegram.org/bot' + this.botToken;
        this.fileUrl = 'https://api.telegram.org/file/bot' + this.botToken;
    }

    async upload(file, fileName, contentType, userId, folderId, options = {}) {
        if (typeof file?.size === 'number' && file.size > MAX_UPLOAD_BYTES) {
            throw new Error(`Telegram 单文件上传上限为 50 MB（当前 ${(file.size / 1024 / 1024).toFixed(1)} MB）`);
        }

        const formData = new FormData();
        formData.append('chat_id', this.chatId);
        // Save operation IDs go first so an uncertain send can be located manually in the chat.
        const operationId = typeof options?.operationId === 'string' ? options.operationId.slice(0, 100) : '';
        const operationLine = operationId ? `Operation ID: ${operationId}\n` : '';
        const caption = `${operationLine}User: ${userId}\nPath: ${folderId}/${fileName}`;
        formData.append('caption', caption.slice(0, 1024));
        formData.append('document', file, fileName);
        const res = await fetch(`${this.apiUrl}/sendDocument`, {
            method: 'POST',
            body: formData
        });

        const responseText = await res.text();
        let data = null;
        try {
            data = JSON.parse(responseText);
        } catch (e) { /* 下方会使用不包含原始响应内容的安全提示 */ }
        if (!res.ok || !data?.ok) {
            let detail = typeof data?.description === 'string' ? data.description : '';
            detail = detail.replace(/\s+/g, ' ').trim();
            for (const secret of [this.botToken, this.chatId].filter(Boolean)) {
                detail = detail.split(String(secret)).join('[已隐藏]');
            }
            detail = detail
                .replace(/\b(bot\d+:)[A-Za-z0-9_-]+/gi, '$1[已隐藏]')
                .replace(/https?:\/\/[^\s"'<>]+/gi, '[服务地址]')
                .slice(0, 300);
            if (!detail) detail = res.ok ? 'Telegram API 返回无效响应' : 'Telegram API 未提供具体原因';
            const status = res.status ? `（HTTP ${res.status}）` : '';
            throw new Error(`Telegram 上传失败${status}：${detail}`);
        }

        // 只上传原文件；如果 Telegram 自行返回预览缩略图 ID，可用于站内预览。
        // 删除时通过 message_id 删除这条原文件消息。
        const doc = data.result.document || {};
        const telegramThumbnail = doc.thumbnail || doc.thumb || data.result.thumb || null;
        return {
            fileId: doc.file_id,
            thumbId: telegramThumbnail?.file_id || null,
            tgMessageId: data.result.message_id || null
        };
    }

    async download(fileId, userId, options = {}) {
        // 1. 获取 File Path
        const res = await fetch(`${this.apiUrl}/getFile?file_id=${encodeURIComponent(fileId)}`);
        let data;
        try {
            data = await res.json();
        } catch (e) {
            throw new Error(`Telegram GetFile Error: HTTP ${res.status}`);
        }

        if (!data.ok) throw new Error(`Telegram GetFile Error: ${data.description}`);

        if (data.result.file_size && data.result.file_size > MAX_DOWNLOAD_BYTES) {
            throw new Error('Telegram Bot API 无法下载超过 20 MB 的文件，请改用 S3/WebDAV 存储');
        }

        const filePath = data.result.file_path;
        const downloadUrl = `${this.fileUrl}/${filePath}`;

        // 2. 获取文件流（透传 Range，让音视频可以拖动进度）
        const fileRes = await fetch(downloadUrl, options.range ? { headers: { Range: options.range } } : undefined);
        // 416：Range 越界，交给调用方按原状态返回
        if (fileRes.status === 416) {
            return {
                stream: null,
                status: 416,
                contentType: null,
                headers: compactHeaders({ 'Content-Range': fileRes.headers.get('Content-Range'), 'Accept-Ranges': 'bytes' })
            };
        }
        // 206 Partial Content 是 Range 请求的正常响应
        if (!fileRes.ok && fileRes.status !== 206) throw new Error(`Telegram Download Error: ${fileRes.status}`);

        return {
            stream: fileRes.body,
            status: fileRes.status,
            contentType: fileRes.headers.get('Content-Type') || 'application/octet-stream',
            headers: compactHeaders({
                'Content-Length': fileRes.headers.get('Content-Length'),
                'Content-Range': fileRes.headers.get('Content-Range'),
                'Accept-Ranges': fileRes.headers.get('Accept-Ranges') || 'bytes',
                'ETag': `"tg-${String(fileId).substring(0, 12)}"`
            })
        };
    }

    // 仅查询对象元信息（提交直传结果时用于确认对象确实存在及其大小）
    async head(fileId) {
        const res = await fetch(`${this.apiUrl}/getFile?file_id=${encodeURIComponent(fileId)}`);
        let data;
        try {
            data = await res.json();
        } catch (e) {
            return null;
        }
        if (!data.ok || !data.result) return null;
        return {
            size: Number(data.result.file_size || 0),
            contentType: null
        };
    }

    // 连接测试：校验 Bot Token，并确认机器人能访问目标会话
    async test() {
        const meRes = await fetch(`${this.apiUrl}/getMe`);
        const me = await meRes.json().catch(() => ({}));
        if (!meRes.ok || !me.ok) {
            throw new Error(`Telegram Bot Token 无效: ${me.description || meRes.status}`);
        }
        const chatRes = await fetch(`${this.apiUrl}/getChat?chat_id=${encodeURIComponent(this.chatId)}`);
        const chat = await chatRes.json().catch(() => ({}));
        if (!chatRes.ok || !chat.ok) {
            throw new Error(`Telegram 无法访问 Chat ${this.chatId}: ${chat.description || chatRes.status}`);
        }
        return { ok: true, message: `Telegram 连接成功（机器人: @${me.result?.username || '?'}，会话: ${chat.result?.title || chat.result?.username || this.chatId}）` };
    }

    async remove(files, folders, userId) {
        if (!files || files.length === 0) return;

        // 从文件记录中提取 tg_message_id；没有 Telegram 消息 ID 的空文件无远端对象可删。
        const messageIds = files
            .map(file => file.tg_message_id)
            .filter(id => id !== null && id !== undefined);
        if (messageIds.length === 0) return;

        // Telegram deleteMessages API 限制每次最多删除 100 条消息。前面批次已删除、后续
        // 批次失败时保留数据库记录；重复删除已删消息可安全重试。
        const chunkSize = 100;
        for (let i = 0; i < messageIds.length; i += chunkSize) {
            const chunk = messageIds.slice(i, i + chunkSize);
            const res = await fetch(`${this.apiUrl}/deleteMessages`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: this.chatId, message_ids: chunk })
            });
            if (!res.ok) throw new Error(`Telegram 删除失败: HTTP ${res.status}`);

            const data = await res.json().catch(() => null);
            if (!data?.ok || data.result === false) {
                throw new Error('Telegram 删除失败：API 未确认消息已删除');
            }
        }
    }

    async list(prefix) {
        // Telegram 不支持列出 Chat 中的文件
        return [];
    }
}
