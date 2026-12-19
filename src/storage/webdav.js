// WebDAV 存储后端
// - 路径逐段编码，避免整段 encodeURIComponent 造成的兼容性问题
// - PROPFIND 优先使用 Depth: infinity，遇到不支持的服务端自动退化为 Depth: 1 递归
// - 目录创建结果缓存，避免批量上传时重复 PROPFIND/MKCOL
// - 对象名使用随机 ID，避免重命名后同名上传覆盖旧内容

import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from './keys.js';

function decodeXml(value) {
    return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
        const key = code.toLowerCase();
        if (key === 'amp') return '&';
        if (key === 'lt') return '<';
        if (key === 'gt') return '>';
        if (key === 'quot') return '"';
        if (key === 'apos') return "'";
        const number = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
        try { return Number.isFinite(number) ? String.fromCodePoint(number) : entity; } catch (e) { return entity; }
    });
}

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

function isInternalKey(key) {
    return /^(?:\.webdisk-versions|\.webdisk-trash|\.webdisk-save-probes)(?:\/|$)/i.test(String(key || '').replace(/^\/+/, ''));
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
        // 历史 mount_path 可能含 `..`；不能把无效 key 静默降级为源根 URL，
        // 否则读取或删除脏数据可能访问到整个 WebDAV 源。
        const safe = toSafeStorageKey(key);
        if (!safe) throw new Error('WebDAV 对象路径无效');
        return `${this.endpoint}/${encodePath(safe)}`;
    }

    // 目录 URL 需要以 "/" 结尾，否则不少 WebDAV 服务端会 301/404
    dirUrl(dirPath) {
        const normalized = normalizeMountPath(dirPath);
        if (normalized === null) throw new Error('WebDAV 目录路径不合法');
        const safe = toSafeStorageKey(normalized);
        return safe ? `${this.endpoint}/${encodePath(safe)}/` : `${this.endpoint}/`;
    }

    hrefToKey(href) {
        let pathname = decodeXml(href || '');
        try {
            pathname = new URL(pathname, this.endpoint).pathname;
        } catch (e) {
            // 保持原始 href
        }
        pathname = safeDecode(pathname);

        // 必须按完整路径段匹配 endpoint 前缀；/dav2 不能误当成 /dav 下的对象。
        if (this.endpointPath && (pathname === this.endpointPath || pathname.startsWith(`${this.endpointPath}/`))) {
            pathname = pathname.slice(this.endpointPath.length);
        }
        return pathname.replace(/^\/+/, '');
    }

    async ensureDir(dirPath) {
        const normalized = normalizeMountPath(dirPath);
        if (normalized === null) throw new Error('WebDAV 目录路径不合法');
        const safe = toSafeStorageKey(normalized);
        if (!safe) return;
        const parts = safe.split('/').filter(Boolean);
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

    async createDirectory(dirPath) {
        const normalized = normalizeMountPath(dirPath);
        if (normalized === null) throw new Error('WebDAV 目录路径不合法');
        const safe = toSafeStorageKey(normalized);
        if (!safe) return;
        await this.ensureDir(safe);
    }

    async putObject(key, body, contentType = 'application/octet-stream', { overwrite = true } = {}) {
        const safe = toSafeStorageKey(key);
        if (!safe) throw new Error('WebDAV 对象路径无效');
        const slash = safe.lastIndexOf('/');
        if (slash >= 0) await this.ensureDir(safe.slice(0, slash));
        const headers = { 'Content-Type': contentType || 'application/octet-stream' };
        if (!overwrite) headers['If-None-Match'] = '*';
        const res = await fetch(this.urlFor(safe), {
            method: 'PUT',
            headers: this.authHeaders(headers),
            body
        });
        if (res.status === 412) throw new Error('远端已存在同名项目');
        if (!res.ok) throw new Error(`WebDAV 上传失败: ${res.status} ${res.statusText}`);
        return { fileId: safe, thumbId: null };
    }

    async moveObject(sourceKey, targetKey, { overwrite = false } = {}) {
        const source = toSafeStorageKey(sourceKey);
        const target = toSafeStorageKey(targetKey);
        if (!source || !target) throw new Error('WebDAV 移动路径无效');
        const slash = target.lastIndexOf('/');
        if (slash >= 0) await this.ensureDir(target.slice(0, slash));
        const res = await fetch(this.urlFor(source), {
            method: 'MOVE',
            headers: this.authHeaders({ Destination: this.urlFor(target), Overwrite: overwrite ? 'T' : 'F' })
        });
        if (res.status === 412 || res.status === 409) throw new Error('远端已存在同名项目');
        if (res.status === 405 || res.status === 501) throw new Error('此 WebDAV 服务不支持 MOVE，无法执行重命名或移动');
        if (!res.ok) throw new Error(`WebDAV 移动失败: ${res.status} ${res.statusText}`);
        return { fileId: target };
    }

    async moveDirectory(sourceKey, targetKey, { overwrite = false } = {}) {
        const source = toSafeStorageKey(sourceKey);
        const target = toSafeStorageKey(targetKey);
        if (!source || !target) throw new Error('WebDAV 移动目录路径无效');
        const slash = target.lastIndexOf('/');
        if (slash >= 0) await this.ensureDir(target.slice(0, slash));
        const res = await fetch(this.dirUrl(source), {
            method: 'MOVE',
            headers: this.authHeaders({ Destination: this.dirUrl(target), Overwrite: overwrite ? 'T' : 'F' })
        });
        if (res.status === 412 || res.status === 409) throw new Error('远端已存在同名项目');
        if (res.status === 405 || res.status === 501) throw new Error('此 WebDAV 服务不支持 MOVE，无法执行重命名或移动');
        if (!res.ok) throw new Error(`WebDAV 移动目录失败: ${res.status} ${res.statusText}`);
        return { path: target };
    }

    async upload(file, fileName, contentType, userId, folderId, options = {}) {
        const key = options?.key
            ? toSafeStorageKey(options.key)
            : buildObjectKey(userId, folderId, fileName);
        const expectedPrefix = `${userId}/${folderId}/`;
        if (!key || !key.startsWith(expectedPrefix)) {
            throw new Error('WebDAV 上传对象路径与目标目录不匹配');
        }
        try {
            await this.putObject(key, file, contentType || 'application/octet-stream', {
                overwrite: options?.overwrite !== false
            });
        } catch (error) {
            // Preserve the adapter's historical upload error contract. putObject exposes a
            // special duplicate-name message for conditional writes; ordinary upload callers
            // have always received the HTTP status for a rejected PUT.
            if (error?.message === '远端已存在同名项目') {
                throw new Error('WebDAV Upload Failed: 412 Precondition Failed', { cause: error });
            }
            const failure = String(error?.message || '').match(/^WebDAV 上传失败:\s*(.+)$/);
            if (failure) throw new Error(`WebDAV Upload Failed: ${failure[1]}`, { cause: error });
            throw error;
        }
        return { fileId: key, thumbId: null };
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
        if (res.status === 404 || res.status === 410) return null;
        if (!res.ok) throw new Error(`WebDAV HEAD failed: ${res.status} ${res.statusText || ''}`.trim());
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
        const source = toSafeStorageKey(sourceKey);
        const target = toSafeStorageKey(targetKey);
        if (!source || !target) throw new Error('WebDAV 复制路径无效');
        const slash = target.lastIndexOf('/');
        if (slash >= 0) await this.ensureDir(target.slice(0, slash));
        const res = await fetch(this.urlFor(source), {
            method: 'COPY',
            headers: this.authHeaders({ Destination: this.urlFor(target), Overwrite: 'T' })
        });
        if (!res.ok) throw new Error(`WebDAV Copy Failed: ${res.status} ${res.statusText}`);
        return { fileId: target, thumbId: null };
    }

    async deleteObject(key) {
        const safe = toSafeStorageKey(key || '');
        if (!safe) throw new Error('WebDAV 对象路径无效');
        const res = await fetch(this.urlFor(safe), { method: 'DELETE', headers: this.authHeaders() });
        if (res.status === 207) throw new Error('WebDAV 删除对象返回未完全成功的多状态响应');
        if (!res.ok && res.status !== 404) {
            throw new Error(`WebDAV 删除对象失败: ${res.status} ${res.statusText}`);
        }
        return { removed: res.status !== 404 };
    }

    async deleteDirectory(dirPath) {
        const safe = toSafeStorageKey(dirPath || '');
        if (!safe || isInternalKey(safe)) throw new Error('WebDAV 目录路径无效');
        const res = await fetch(this.dirUrl(safe), { method: 'DELETE', headers: this.authHeaders() });
        if (res.status === 404) return { removed: false };
        if (res.status === 207) {
            const body = await res.text();
            const statuses = [...body.matchAll(/<(?:[A-Za-z0-9]+:)?status>\s*HTTP\/\d(?:\.\d)?\s+(\d{3})/gi)]
                .map(match => Number(match[1]));
            if (!statuses.length || statuses.some(status => (status < 200 || status >= 300) && status !== 404)) {
                throw new Error('WebDAV 删除目录返回未完全成功的多状态响应');
            }
            return { removed: true };
        }
        if (!res.ok) throw new Error(`WebDAV 删除目录失败: ${res.status} ${res.statusText}`);
        return { removed: true };
    }

    async remove(files, folders, userId) {
        const requestedFolders = [];
        for (const folder of folders || []) {
            const rawPath = folder.mount_path || folder.remotePath || '';
            if (!rawPath) continue; // 普通 WebDAV 目录没有远端路径映射。
            const safePath = toSafeStorageKey(rawPath);
            if (!safePath || isInternalKey(safePath)) throw new Error('WebDAV 目录路径无效');
            requestedFolders.push(safePath);
        }
        // 删除最上层目录即可；WebDAV DELETE collection 会递归删除其内容。
        const folderPaths = requestedFolders
            .filter(path => !requestedFolders.some(parent => parent !== path && path.startsWith(`${parent}/`)))
            .sort((a, b) => a.localeCompare(b));

        const targets = [];
        for (const file of files || []) {
            if (!file?.file_id) continue;
            const safeKey = toSafeStorageKey(file.file_id);
            if (!safeKey) throw new Error('WebDAV 对象路径无效');
            targets.push(safeKey);
        }

        const failures = [];
        const removedPrefixes = [];
        for (const path of folderPaths) {
            try {
                await this.deleteDirectory(path);
                removedPrefixes.push(path);
            } catch (e) {
                failures.push(`目录删除失败（${path}）：${e.message}`);
            }
        }

        const standaloneTargets = targets.filter(key =>
            !removedPrefixes.some(prefix => key === prefix || key.startsWith(`${prefix}/`))
        );
        const CONCURRENT_LIMIT = 5;
        for (let i = 0; i < standaloneTargets.length; i += CONCURRENT_LIMIT) {
            const chunk = standaloneTargets.slice(i, i + CONCURRENT_LIMIT);
            const results = await Promise.allSettled(chunk.map(path => this.deleteObject(path)));
            for (let index = 0; index < results.length; index++) {
                if (results[index].status === 'rejected') {
                    failures.push(`对象删除失败（${chunk[index]}）：${results[index].reason?.message || '未知错误'}`);
                }
            }
        }
        // 不自动清理空父目录：挂载路径可能本身就是该目录，删单个文件不能连带删挂载点。
        if (failures.length) throw new Error(`WebDAV 删除失败：${failures.join('；')}`);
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
            const typeMatch = block.match(/<(?:[A-Za-z0-9]+:)?getcontenttype>([\s\S]*?)<\//i);

            const key = this.hrefToKey(hrefMatch[1].trim()).replace(/\/+$/, '');
            if (!key) continue;

            items.push({
                key,
                name: key.split('/').pop(),
                isCollection,
                size: sizeMatch ? parseInt(sizeMatch[1], 10) : 0,
                contentType: typeMatch ? decodeXml(typeMatch[1].trim()) : null,
                updatedAt: dateMatch && dateMatch[1] ? new Date(decodeXml(dateMatch[1].trim())).getTime() : Date.now()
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

    async listDirectory(dirPath = '/') {
        const normalized = normalizeMountPath(typeof dirPath === 'string' ? dirPath : '/');
        if (normalized === null) throw new Error('WebDAV 目录路径不合法');
        const prefix = toSafeStorageKey(normalized);
        if (isInternalKey(prefix)) throw new Error('WebDAV 系统保留目录不可浏览');
        const response = await this.propfind(prefix, '1');
        if (response.status === 404) throw new Error(`WebDAV 目录不存在：${normalized}`);

        const items = this.parsePropfindResponse(response.text);
        const self = items.find(item => item.key === prefix);
        if (prefix && self && !self.isCollection) throw new Error(`WebDAV 路径不是目录：${normalized}`);

        const childPrefix = prefix ? `${prefix}/` : '';
        const result = { folders: [], files: [] };
        for (const item of items) {
            const key = item.key.replace(/^\/+/, '').replace(/\/+$/, '');
            if (!key || key === prefix) continue; // PROPFIND 通常也返回目录自身
            if (prefix && !key.startsWith(childPrefix)) continue;
            const name = key.slice(childPrefix.length);
            if (!name || name.includes('/')) continue; // 只返回当前目录的直接子项
            const safePath = normalizeMountPath('/' + key);
            if (safePath === null) continue;
            // 版本与回收站备份是本系统的内部对象，不能作为普通文件展示。
            if (!prefix && isInternalKey(key)) continue;
            if (item.isCollection) {
                result.folders.push({ name, path: safePath, updatedAt: item.updatedAt });
            } else {
                result.files.push({
                    name,
                    fileId: safePath.replace(/^\/+/, ''),
                    size: item.size,
                    contentType: item.contentType,
                    updatedAt: item.updatedAt
                });
            }
        }
        result.folders.sort((a, b) => a.name.localeCompare(b.name));
        result.files.sort((a, b) => a.name.localeCompare(b.name));
        return result;
    }

    async list(prefix) {
        const normalizedPrefix = String(prefix || '').replace(/^\/+/, '').replace(/\/+$/, '');

        try {
            const { text } = await this.propfind(normalizedPrefix, 'infinity');
            const items = this.parsePropfindResponse(text);
            return items
                .filter(item => !item.isCollection)
                .filter(item => item.key && !isInternalKey(item.key))
                .filter(item => normalizedPrefix === '' || item.key === normalizedPrefix || item.key.startsWith(`${normalizedPrefix}/`))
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
                if (prefix && key !== prefix && !key.startsWith(`${prefix}/`)) continue;

                if (item.isCollection) {
                    if (key !== dirKey && !isInternalKey(key)) queue.push(key);
                } else {
                    results.push({ fileId: key, size: item.size, updatedAt: item.updatedAt });
                    if (results.length >= 50000) break;
                }
            }
        }
        if (results.length >= 50000) {
            throw new Error('WebDAV 列表超过 50000 个对象的安全上限，拒绝返回不完整结果');
        }
        if (queue.length > 0) {
            throw new Error('WebDAV 列表超过 5000 个目录请求的安全上限，拒绝返回不完整结果');
        }
        return results.filter(item => !isInternalKey(item.fileId));
    }
}
