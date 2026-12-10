// WebDAV 存储后端
// - 路径逐段编码，避免整段 encodeURIComponent 造成的兼容性问题
// - PROPFIND 优先使用 Depth: infinity，遇到不支持的服务端自动退化为 Depth: 1 递归
// - 目录创建结果缓存，避免批量上传时重复 PROPFIND/MKCOL
// - 对象名使用随机 ID，避免重命名后同名上传覆盖旧内容

import { buildObjectKey, toSafeStorageKey } from './keys.js';

function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch (e) {
        return value;
    }
}

function compactHeaders(headers) {
    const out = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (value !== null && value !== undefined && value !== '') out[key] = String(value);
    }
    return out;
}

export class WebDAVStorage {
    constructor(config) {
        if (!config) throw new Error('WebDAV 配置对象为空');
        if (!config.endpoint) throw new Error('WebDAV Endpoint 未填写，请进入后台设置');

        this.endpoint = String(config.endpoint).replace(/\/+$/, '');
        this.username = config.username || '';
        this.password = config.password || '';
        this.authHeader = (this.username || this.password)
            ? 'Basic ' + btoa(`${this.username}:${this.password}`)
            : null;
        this.ensuredDirs = new Set();

        try {
            this.endpointPath = safeDecode(new URL(this.endpoint).pathname).replace(/\/+$/, '');
        } catch (e) {
            this.endpointPath = '';
        }
    }

    authHeaders(extra = {}) {
        return this.authHeader ? { ...extra, Authorization: this.authHeader } : { ...extra };
    }

    urlFor(key) {
        // 兜底：历史上 mount_path 允许过 `..`，这类脏数据拼进 URL 后会被服务端
        // 归一化成源目录之外的路径（越权）。统一在拼 URL 这一步消掉。
        const safe = toSafeStorageKey(key);
        return safe ? `${this.endpoint}/${encodePath(safe)}` : `${this.endpoint}/`;
    }

    // 目录 URL 需要以 "/" 结尾，否则不少 WebDAV 服务端会 301/404
    dirUrl(dirPath) {
        const safe = toSafeStorageKey(dirPath);
        return safe ? `${this.endpoint}/${encodePath(safe)}/` : `${this.endpoint}/`;
    }

    hrefToKey(href) {
        let pathname = href || '';
        try {
            pathname = new URL(href, this.endpoint).pathname;
        } catch (e) {
            // 保持原始 href
        }
        pathname = safeDecode(pathname);

        if (this.endpointPath && pathname.startsWith(this.endpointPath)) {
            pathname = pathname.slice(this.endpointPath.length);
        }
        return pathname.replace(/^\/+/, '');
    }

    async ensureDir(dirPath) {
        const parts = String(dirPath).split('/').filter(Boolean);
        let current = '';

        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (this.ensuredDirs.has(current)) continue;

            const url = this.dirUrl(current);
            const check = await fetch(url, {
                method: 'PROPFIND',
                headers: this.authHeaders({ Depth: '0' })
            });

            if (check.status === 404) {
                const created = await fetch(url, {
                    method: 'MKCOL',
                    headers: this.authHeaders()
                });
                if (!created.ok && created.status !== 405) {
                    throw new Error(`WebDAV 创建目录失败: ${created.status} ${created.statusText}`);
                }
            } else if (!check.ok) {
                throw new Error(`WebDAV 检查目录失败: ${check.status}`);
            }

            this.ensuredDirs.add(current);
        }
    }

    async upload(file, fileName, contentType, userId, folderId) {
        const dirPath = `${userId}/${folderId}`;
        await this.ensureDir(dirPath);

        const key = buildObjectKey(userId, folderId, fileName);
        const res = await fetch(this.urlFor(key), {
            method: 'PUT',
            headers: this.authHeaders({ 'Content-Type': contentType || 'application/octet-stream' }),
            body: file
        });

        if (!res.ok) {
            throw new Error(`WebDAV Upload Failed: ${res.status} ${res.statusText}`);
        }

        return {
            fileId: key,
            thumbId: null
        };
    }

    async download(fileId, userId, options = {}) {
        const res = await fetch(this.urlFor(fileId), {
            method: 'GET',
            headers: this.authHeaders(options.range ? { Range: options.range } : {})
        });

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
        if (!res.ok && res.status !== 206) throw new Error(`WebDAV Download Failed: ${res.status}`);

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
        const res = await fetch(this.urlFor(fileId), { method: 'HEAD', headers: this.authHeaders() });
        if (!res.ok) return null;
        return {
            size: Number(res.headers.get('Content-Length') || 0),
            contentType: res.headers.get('Content-Type') || null
        };
    }

    // 连接测试：对根目录做一次 Depth: 0 的 PROPFIND
    async test() {
        const res = await fetch(this.dirUrl(''), {
            method: 'PROPFIND',
            headers: this.authHeaders({ Depth: '0' })
        });
        if (res.status === 401 || res.status === 403) {
            throw new Error(`WebDAV 认证失败: HTTP ${res.status}`);
        }
        if (!res.ok && res.status !== 207) {
            throw new Error(`WebDAV 连接失败: HTTP ${res.status}`);
        }
        return { ok: true, message: 'WebDAV 连接成功' };
    }

    // 服务端复制对象（WebDAV COPY、版本恢复等场景）
    // WebDAV COPY 的语义是：把 Request-URI 指向的资源复制到 Destination 指向的位置
    async copy(sourceKey, targetKey) {
        const res = await fetch(this.urlFor(sourceKey), {
            method: 'COPY',
            headers: this.authHeaders({ Destination: this.urlFor(targetKey), Overwrite: 'T' })
        });
        if (!res.ok) throw new Error(`WebDAV Copy Failed: ${res.status} ${res.statusText}`);
        return { fileId: targetKey, thumbId: null };
    }

    async remove(files, folders, userId) {
        const targets = (files || []).map(f => f.file_id).filter(Boolean);
        const dirsToCheck = new Set();

        for (const path of targets) {
            const lastSlash = path.lastIndexOf('/');
            if (lastSlash !== -1) dirsToCheck.add(path.substring(0, lastSlash));
        }

        const CONCURRENT_LIMIT = 5;
        for (let i = 0; i < targets.length; i += CONCURRENT_LIMIT) {
            const chunk = targets.slice(i, i + CONCURRENT_LIMIT);
            await Promise.all(chunk.map(async (path) => {
                try {
                    await fetch(this.urlFor(path), {
                        method: 'DELETE',
                        headers: this.authHeaders()
                    });
                } catch (e) {
                    console.error(`WebDAV Delete Error (${path}):`, e);
                }
            }));
        }

        for (const dir of dirsToCheck) {
            await this.deleteDirIfEmpty(dir);
        }
    }

    async deleteDirIfEmpty(dirPath) {
        try {
            const url = this.dirUrl(dirPath);
            const res = await fetch(url, {
                method: 'PROPFIND',
                headers: this.authHeaders({ Depth: '1' })
            });
            if (!res.ok) return;

            const text = await res.text();
            const responseCount = (text.match(/<(?:[A-Za-z0-9]+:)?response\b/gi) || []).length;

            if (responseCount <= 1) {
                await fetch(url, {
                    method: 'DELETE',
                    headers: this.authHeaders()
                });
            }
        } catch (e) {
            console.warn(`清理空目录失败 ${dirPath}:`, e);
        }
    }

    parsePropfindResponse(text) {
        const items = [];
        const blocks = text.match(/<(?:[A-Za-z0-9]+:)?response\b[\s\S]*?<\/(?:[A-Za-z0-9]+:)?response>/gi) || [];

        for (const block of blocks) {
            const hrefMatch = block.match(/<(?:[A-Za-z0-9]+:)?href>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?href>/i);
            if (!hrefMatch) continue;

            const isCollection = /<(?:[A-Za-z0-9]+:)?collection\b/i.test(block);
            const sizeMatch = block.match(/<(?:[A-Za-z0-9]+:)?getcontentlength>(\d+)<\//i);
            const dateMatch = block.match(/<(?:[A-Za-z0-9]+:)?getlastmodified>([\s\S]*?)<\//i);

            const key = this.hrefToKey(hrefMatch[1].trim()).replace(/\/+$/, '');
            if (!key) continue;

            items.push({
                key,
                isCollection,
                size: sizeMatch ? parseInt(sizeMatch[1], 10) : 0,
                updatedAt: dateMatch && dateMatch[1] ? new Date(dateMatch[1]).getTime() : Date.now()
            });
        }
        return items;
    }

    async propfind(dirPath, depth) {
        const url = this.dirUrl(dirPath);
        const res = await fetch(url, {
            method: 'PROPFIND',
            headers: this.authHeaders({ Depth: depth })
        });

        if (res.status === 404) return { status: 404, text: '' };
        if (!res.ok) {
            const err = new Error(`WebDAV PROPFIND failed: ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return { status: res.status, text: await res.text() };
    }

    async list(prefix) {
        const normalizedPrefix = String(prefix || '').replace(/^\/+/, '').replace(/\/+$/, '');

        try {
            const { text } = await this.propfind(normalizedPrefix, 'infinity');
            const items = this.parsePropfindResponse(text);
            return items
                .filter(item => !item.isCollection)
                .filter(item => item.key && (normalizedPrefix === '' || item.key.startsWith(normalizedPrefix)))
                .map(item => ({ fileId: item.key, size: item.size, updatedAt: item.updatedAt }));
        } catch (e) {
            // 许多 WebDAV 服务端（Nextcloud/SabreDAV 等）禁用 Depth: infinity
            if (![400, 403, 405, 501].includes(e.status)) throw e;
            return await this.listRecursive(normalizedPrefix);
        }
    }

    async listRecursive(prefix) {
        const results = [];
        const queue = [prefix];
        const visited = new Set();
        let guard = 0;

        while (queue.length > 0 && results.length < 50000 && guard < 5000) {
            const dir = queue.shift();
            const dirKey = String(dir || '').replace(/\/+$/, '');
            if (visited.has(dirKey)) continue;
            visited.add(dirKey);
            guard++;

            let response;
            try {
                response = await this.propfind(dirKey, '1');
            } catch (e) {
                if (e.status === 404) continue;
                throw e;
            }
            if (response.status === 404) continue;

            for (const item of this.parsePropfindResponse(response.text)) {
                const key = item.key.replace(/\/+$/, '');
                if (!key) continue;
                if (prefix && !key.startsWith(prefix)) continue;

                if (item.isCollection) {
                    if (key !== dirKey) queue.push(key);
                } else {
                    results.push({ fileId: key, size: item.size, updatedAt: item.updatedAt });
                }
            }
        }
        return results;
    }
}
