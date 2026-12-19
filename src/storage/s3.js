import { AwsClient } from 'aws4fetch';
import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from './keys.js';

// S3 Key 编码：仅对每个路径段编码，保留 "/" 作为分隔符。
// 之前对整条 key 使用 encodeURIComponent 会把 "/" 变成 "%2F"，
// 部分 S3 兼容实现会把它当成字面字符，导致 list/download 路径不一致。
function encodeKey(key) {
    return String(key).split('/').map(encodeURIComponent).join('/');
}

// toSafeStorageKey normalizes mount paths by dropping a trailing slash. S3 object
// keys and ListObjects prefixes use that slash as a meaningful directory boundary,
// so retain it after sanitizing (but never turn an unsafe/empty path into "/").
function safeKeyWithTrailingSlash(key, { allowRoot = false } = {}) {
    const normalized = normalizeMountPath(key);
    if (normalized === null) throw new Error('S3 对象路径不合法');
    const safeKey = toSafeStorageKey(normalized);
    if (!safeKey && !allowRoot) throw new Error('S3 对象路径无效');
    return safeKey && /[\\/]\s*$/.test(key) ? `${safeKey}/` : safeKey;
}

const isSaveProtocolProbeKey = key => /^\.webdisk-save-probes(?:\/|$)/i.test(String(key || '').replace(/^\/+/, ''));

function decodeXmlEntities(value) {
    return String(value)
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function compactHeaders(headers) {
    const out = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (value !== null && value !== undefined && value !== '') out[key] = String(value);
    }
    return out;
}

export class S3Storage {
    constructor(config) {
        this.client = new AwsClient({
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
            service: 's3',
            region: config.region || 'auto',
        });
        this.endpoint = String(config.endpoint || '').replace(/\/+$/, '');
        this.bucketName = config.bucketName;
        this.publicUrl = config.publicUrl;

        if (!this.endpoint || !this.bucketName) {
            throw new Error('S3 配置不完整：endpoint 与 bucketName 为必填项');
        }
    }

    objectUrl(key) {
        const safeKey = safeKeyWithTrailingSlash(key);
        return `${this.endpoint}/${encodeURIComponent(this.bucketName)}/${encodeKey(safeKey)}`;
    }

    async upload(file, fileName, contentType, userId, folderId, options = {}) {
        const key = options?.key ? safeKeyWithTrailingSlash(options.key) : buildObjectKey(userId, folderId, fileName);
        const headers = { 'Content-Type': contentType || 'application/octet-stream' };
        // Save transactions use an operation-specific random key. Conditional creation prevents
        // an unexpected collision from replacing an object that belongs to another writer.
        if (options?.overwrite === false) headers['If-None-Match'] = '*';
        const res = await this.client.fetch(this.objectUrl(key), {
            method: 'PUT',
            headers,
            body: file
        });

        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`S3 Upload Failed: ${res.status} ${text}`.trim());
        }

        return {
            fileId: key,
            thumbId: null
        };
    }

    async download(fileId, userId, options = {}) {
        const headers = {};
        if (options.range) headers.Range = options.range;
        const res = await this.client.fetch(this.objectUrl(fileId), { method: 'GET', headers });
        // 416：Range 越界，交给调用方按原状态返回
        if (res.status === 416) {
            return {
                stream: null,
                status: 416,
                contentType: null,
                headers: compactHeaders({ 'Content-Range': res.headers.get('Content-Range'), 'Accept-Ranges': 'bytes' })
            };
        }
        // 206 Partial Content 是 Range 请求的正常响应
        if (!res.ok && res.status !== 206) throw new Error(`S3 Download Error: ${res.status}`);

        return {
            stream: res.body,
            status: res.status,
            contentType: res.headers.get('Content-Type') || 'application/octet-stream',
            headers: compactHeaders({
                'Content-Length': res.headers.get('Content-Length'),
                'Content-Range': res.headers.get('Content-Range'),
                'Accept-Ranges': res.headers.get('Accept-Ranges') || 'bytes',
                'ETag': res.headers.get('ETag'),
                'Last-Modified': res.headers.get('Last-Modified')
            })
        };
    }

    // 仅查询对象元信息（提交直传结果时用于确认对象确实存在及其大小）
    async head(fileId) {
        const res = await this.client.fetch(this.objectUrl(fileId), { method: 'HEAD' });
        if (res.status === 404 || res.status === 410) return null;
        if (!res.ok) throw new Error(`S3 Head Error: ${res.status} ${res.statusText || ''}`.trim());
        return {
            size: Number(res.headers.get('Content-Length') || 0),
            contentType: res.headers.get('Content-Type') || null
        };
    }

    // 预签名下载：浏览器直接连 S3，不经过 Worker（突破流量与时长限制）
    async presignDownload(fileId, { expires = 3600, filename = null, contentType = null } = {}) {
        const url = new URL(this.objectUrl(fileId));
        url.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.min(expires, 7 * 24 * 3600))));
        if (filename) url.searchParams.set('response-content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
        if (contentType) url.searchParams.set('response-content-type', contentType);
        const signed = await this.client.sign(url.toString(), { method: 'GET', aws: { signQuery: true } });
        return signed.url;
    }

    // 预签名上传：客户端用 PUT 直接把文件写到 S3
    async presignUpload(fileId, { expires = 3600, contentLength } = {}) {
        if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
            throw new Error('S3 直传必须指定有效的 Content-Length');
        }
        const url = new URL(this.objectUrl(fileId));
        url.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.min(expires, 7 * 24 * 3600))));
        // Bind the actual HTTP body length into SigV4. Browsers control this forbidden header
        // and derive it from the uploaded Blob/File, so callers cannot claim a smaller size.
        // Content-Type remains unsigned and may be selected by the browser.
        const signed = await this.client.sign(url.toString(), {
            method: 'PUT',
            headers: { 'Content-Length': String(contentLength) },
            aws: { signQuery: true, allHeaders: true }
        });
        return signed.url;
    }

    // 连接测试：只列出 1 个对象，验证 endpoint / 凭据 / 桶名是否正确
    async test() {
        const params = new URLSearchParams({ 'list-type': '2', 'max-keys': '1' });
        const url = `${this.endpoint}/${encodeURIComponent(this.bucketName)}?${params.toString()}`;
        const res = await this.client.fetch(url, { method: 'GET' });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`S3 连接失败: HTTP ${res.status} ${text.slice(0, 200)}`.trim());
        }
        return { ok: true, message: `S3 连接成功（存储桶: ${this.bucketName}）` };
    }

    // 服务端复制对象（WebDAV COPY、版本恢复等场景）
    async copy(sourceKey, targetKey) {
        const safeSourceKey = safeKeyWithTrailingSlash(sourceKey);
        const safeTargetKey = safeKeyWithTrailingSlash(targetKey);
        const res = await this.client.fetch(this.objectUrl(safeTargetKey), {
            method: 'PUT',
            headers: { 'x-amz-copy-source': `/${encodeURIComponent(this.bucketName)}/${encodeKey(safeSourceKey)}` }
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`S3 Copy Failed: ${res.status} ${text}`.trim());
        }
        return { fileId: safeTargetKey, thumbId: null };
    }

    async remove(files, folders, userId) {
        if (!files || files.length === 0) return;

        const keysToDelete = files.map(f => f.file_id).filter(Boolean);
        const dirsToCheck = new Set();

        for (const key of keysToDelete) {
            const lastSlash = key.lastIndexOf('/');
            if (lastSlash !== -1) dirsToCheck.add(key.substring(0, lastSlash));
        }

        // 分批并发删除，避免触发 Worker 子请求限制。404 视为已删除，其他失败必须
        // 向上抛出，避免调用方在对象仍存在时先清除数据库记录。
        const CONCURRENT_LIMIT = 10;
        for (let i = 0; i < keysToDelete.length; i += CONCURRENT_LIMIT) {
            const chunk = keysToDelete.slice(i, i + CONCURRENT_LIMIT);
            const results = await Promise.allSettled(chunk.map(async (key) => {
                const response = await this.client.fetch(this.objectUrl(key), { method: 'DELETE' });
                if (!response.ok && response.status !== 404) {
                    throw new Error(`HTTP ${response.status}`);
                }
            }));
            const failures = results.flatMap((result, index) => result.status === 'rejected'
                ? [`${chunk[index]}: ${result.reason?.message || '未知错误'}`]
                : []);
            if (failures.length) throw new Error(`S3 删除失败：${failures.join('；')}`);
        }

        const dirsArray = Array.from(dirsToCheck);
        for (let i = 0; i < dirsArray.length; i += CONCURRENT_LIMIT) {
            const chunk = dirsArray.slice(i, i + CONCURRENT_LIMIT);
            await Promise.all(chunk.map(dir => this.cleanupEmptyDir(dir)));
        }
    }

    async cleanupEmptyDir(dir) {
        try {
            const contents = await this.list(dir + '/');
            if (contents.length === 0) {
                await this.client.fetch(this.objectUrl(dir + '/'), { method: 'DELETE' });
            }
        } catch (e) {
            // S3 不强制要求目录对象，忽略清理错误
        }
    }

    /**
     * 列出前缀下的全部对象（自动分页）。
     * 旧实现只请求第一页，超过 1000 个对象时扫描导入会静默丢失数据。
     */
    async list(prefix) {
        const files = [];
        let continuationToken = null;
        let page = 0;
        const listPrefix = safeKeyWithTrailingSlash(prefix == null ? '' : prefix, { allowRoot: true });

        do {
            const params = new URLSearchParams({
                'list-type': '2',
                'prefix': listPrefix
            });
            if (continuationToken) params.set('continuation-token', continuationToken);

            const url = `${this.endpoint}/${encodeURIComponent(this.bucketName)}?${params.toString()}`;
            const res = await this.client.fetch(url, { method: 'GET' });

            if (!res.ok) {
                const errText = await res.text().catch(() => '');
                throw new Error(`S3 List Error: ${res.status} - ${errText}`);
            }

            const text = await res.text();
            const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
            let match;
            while ((match = contentsRegex.exec(text)) !== null) {
                const itemStr = match[1];
                const keyMatch = itemStr.match(/<Key>([\s\S]*?)<\/Key>/);
                const sizeMatch = itemStr.match(/<Size>(\d+)<\/Size>/);
                const dateMatch = itemStr.match(/<LastModified>([\s\S]*?)<\/LastModified>/);
                if (!keyMatch) continue;

                files.push({
                    fileId: decodeXmlEntities(keyMatch[1]),
                    size: sizeMatch ? parseInt(sizeMatch[1], 10) : 0,
                    updatedAt: dateMatch ? new Date(dateMatch[1]).getTime() : Date.now()
                });
            }

            const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text);
            const tokenMatch = text.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
            if (truncated && !tokenMatch) {
                throw new Error('S3 List Error: truncated response is missing a continuation token');
            }
            continuationToken = truncated && tokenMatch ? decodeXmlEntities(tokenMatch[1]) : null;
            if (truncated && !continuationToken) {
                throw new Error('S3 List Error: truncated response has an empty continuation token');
            }
            page++;
        } while (continuationToken && page < 50);

        if (continuationToken) {
            throw new Error('S3 List Error: listing exceeded the 50-page safety limit');
        }
        return files.filter(file => !isSaveProtocolProbeKey(file.fileId));
    }
}
