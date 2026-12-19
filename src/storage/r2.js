// Cloudflare R2 存储后端（原生绑定，免流量费）
// - 与 S3/WebDAV 相同的接口：upload / download / head / remove / list / copy
// - download 支持 Range（通过 R2 的 range 选项），返回 206 + Content-Range
// - R2 绑定不支持预签名 URL；需要预签名直传时请改用「S3 兼容」模式并填入 R2 的 S3 API 端点

import { buildObjectKey } from './keys.js';

const isSaveProtocolProbeKey = key => /^\.webdisk-save-probes(?:\/|$)/i.test(String(key || '').replace(/^\/+/, ''));

export class R2Storage {
    constructor(bucket) {
        if (!bucket) throw new Error('R2 存储桶未绑定');
        this.bucket = bucket;
    }

    async upload(file, fileName, contentType, userId, folderId, options = {}) {
        const key = options?.key || buildObjectKey(userId, folderId, fileName);
        const result = await this.bucket.put(key, file, {
            httpMetadata: { contentType: contentType || 'application/octet-stream' },
            ...(options?.overwrite === false ? { onlyIf: { etagDoesNotMatch: '*' } } : {})
        });
        if (options?.overwrite === false && !result) {
            throw new Error('R2 operation-specific object key already exists');
        }
        return { fileId: key, thumbId: null };
    }

    async download(fileId, userId, options = {}) {
        const object = options.range
            ? await this.bucket.get(fileId, { range: new Headers({ Range: options.range }) })
            : await this.bucket.get(fileId);
        if (!object) throw new Error(`R2 Download Error: 404 (${fileId})`);

        const headers = {
            'Accept-Ranges': 'bytes',
            'ETag': object.httpEtag,
            'Last-Modified': object.uploaded ? object.uploaded.toUTCString() : undefined
        };
        let status = 200;
        if (object.range) {
            status = 206;
            const start = object.range.offset ?? 0;
            const length = object.range.length ?? (object.size - start);
            headers['Content-Range'] = `bytes ${start}-${start + length - 1}/${object.size}`;
            headers['Content-Length'] = String(length);
        } else {
            headers['Content-Length'] = String(object.size);
        }

        return {
            stream: object.body,
            status,
            contentType: object.httpMetadata?.contentType || 'application/octet-stream',
            headers
        };
    }

    async head(fileId) {
        const object = await this.bucket.head(fileId);
        if (!object) return null;
        return {
            size: Number(object.size || 0),
            contentType: object.httpMetadata?.contentType || null
        };
    }

    // 连接测试：只列出 1 个对象
    async test() {
        const result = await this.bucket.list({ limit: 1 });
        return { ok: true, message: `R2 连接成功（存储桶可访问）` };
    }

    async copy(sourceKey, targetKey) {
        const source = await this.bucket.get(sourceKey);
        if (!source) throw new Error(`R2 Copy Failed: 源对象不存在 (${sourceKey})`);
        await this.bucket.put(targetKey, source.body, { httpMetadata: source.httpMetadata });
        return { fileId: targetKey, thumbId: null };
    }

    async remove(files, folders, userId) {
        if (!files || files.length === 0) return;
        const keys = files.map(f => f.file_id).filter(Boolean);
        for (let i = 0; i < keys.length; i += 1000) {
            await this.bucket.delete(keys.slice(i, i + 1000));
        }
    }

    async list(prefix) {
        const files = [];
        let cursor = undefined;
        let page = 0;
        do {
            const result = await this.bucket.list({ prefix, cursor, limit: 1000 });
            for (const object of result.objects || []) {
                files.push({
                    fileId: object.key,
                    size: Number(object.size || 0),
                    updatedAt: object.uploaded ? object.uploaded.getTime() : Date.now()
                });
            }
            const truncated = Boolean(result.truncated);
            const nextCursor = truncated ? result.cursor : undefined;
            if (truncated && (typeof nextCursor !== 'string' || !nextCursor)) {
                throw new Error('R2 列表响应缺少有效的分页游标，拒绝返回不完整结果');
            }
            cursor = nextCursor;
            page++;
        } while (cursor && page < 50);
        if (cursor) throw new Error('R2 列表超过 50 页安全上限，拒绝返回不完整结果');
        return files.filter(file => !isSaveProtocolProbeKey(file.fileId));
    }
}
