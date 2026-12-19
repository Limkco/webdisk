import { constants as fsConstants } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import {
    access, copyFile, lstat, mkdir, realpath, rename, readdir, rm, rmdir, stat, unlink
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from '../storage/keys.js';

const MAX_FILES = 50_000;
const MAX_DIRECTORIES = 5_000;
const MIME_TYPES = new Map([
    ['.7z', 'application/x-7z-compressed'], ['.avi', 'video/x-msvideo'], ['.avif', 'image/avif'],
    ['.bmp', 'image/bmp'], ['.css', 'text/css; charset=utf-8'], ['.csv', 'text/csv; charset=utf-8'],
    ['.doc', 'application/msword'], ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['.gif', 'image/gif'], ['.heic', 'image/heic'], ['.html', 'text/html; charset=utf-8'], ['.ico', 'image/x-icon'],
    ['.jpeg', 'image/jpeg'], ['.jpg', 'image/jpeg'], ['.js', 'text/javascript; charset=utf-8'],
    ['.json', 'application/json; charset=utf-8'], ['.m4a', 'audio/mp4'], ['.mkv', 'video/x-matroska'],
    ['.mov', 'video/quicktime'], ['.mp3', 'audio/mpeg'], ['.mp4', 'video/mp4'], ['.pdf', 'application/pdf'],
    ['.png', 'image/png'], ['.ppt', 'application/vnd.ms-powerpoint'],
    ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['.svg', 'image/svg+xml'], ['.tar', 'application/x-tar'], ['.txt', 'text/plain; charset=utf-8'],
    ['.wav', 'audio/wav'], ['.webm', 'video/webm'], ['.webp', 'image/webp'], ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['.zip', 'application/zip']
]);
const isInternalKey = key => /^(?:\.webdisk-versions|\.webdisk-trash|\.webdisk-save-probes)(?:\/|$)/i.test(String(key || ''));
const isTemporaryName = name => /^\.webdisk-(?:upload|copy)-[a-f\d-]+\.tmp$/i.test(String(name || ''));
const hasTemporarySegment = key => String(key || '').split('/').some(isTemporaryName);

function assertWithin(root, target, { allowRoot = true } = {}) {
    const rel = relative(root, target);
    if ((rel === '' && allowRoot) || (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return;
    throw new Error('本地存储路径越界，操作已拒绝');
}

function relativeDirectorySegments(input, fallback) {
    let value = typeof input === 'string' && input.trim() ? input.trim() : String(fallback || '');
    if (!value) throw new Error('本地存储源缺少隔离目录');
    if (value.includes('\0')) throw new Error('本地存储目录包含无效字符');
    value = value.replace(/\\/g, '/');
    if (value.startsWith('/') || value.startsWith('//') || isAbsolute(value) || win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
        throw new Error('本地存储源目录必须是 NODE_STORAGE_ROOT 下的相对路径');
    }
    const segments = value.split('/').filter(segment => segment && segment !== '.');
    if (segments.some(segment => segment.trim() === '..')) {
        throw new Error('本地存储源目录不能包含 ..');
    }
    if (segments.length === 0) throw new Error('本地存储源目录不能直接使用 NODE_STORAGE_ROOT 根目录');
    return segments;
}

function toNodeReadable(body) {
    if (body === null || body === undefined) return Readable.from([]);
    if (typeof body?.stream === 'function') return Readable.fromWeb(body.stream());
    if (body && typeof body.getReader === 'function') return Readable.fromWeb(body);
    if (body instanceof Readable) return body;
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Readable.from([body]);
    if (body instanceof ArrayBuffer) return Readable.from([Buffer.from(body)]);
    if (typeof body === 'string') return Readable.from([body]);
    if (body && typeof body[Symbol.asyncIterator] === 'function') return Readable.from(body);
    throw new TypeError('不支持的本地存储上传数据类型');
}

function byteRange(range, size) {
    if (!range) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!match || size <= 0 || (!match[1] && !match[2])) return { invalid: true };
    let start;
    let end;
    if (!match[1]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
        return { invalid: true };
    }
    return { start, end };
}

/** Local filesystem adapter. All object keys are jailed below an operator-selected root. */
export class LocalStorage {
    constructor({ storageRoot, directory, sourceId = '' } = {}) {
        if (typeof storageRoot !== 'string' || !storageRoot.trim()) {
            throw new Error('本地存储尚未配置 NODE_STORAGE_ROOT');
        }
        this.configuredRoot = resolve(storageRoot);
        const isolatedDirectory = typeof directory === 'string' && directory.trim()
            ? directory
            : `sources/${createHash('sha256').update(String(sourceId || '')).digest('hex')}`;
        this.relativeDirectory = relativeDirectorySegments(isolatedDirectory, '');
        this.ready = null;
        this.root = null;
    }

    async getRoot() {
        if (!this.ready) {
            this.ready = this.initialize().catch(error => {
                this.ready = null;
                throw error;
            });
        }
        return this.ready;
    }

    async initialize() {
        await mkdir(this.configuredRoot, { recursive: true, mode: 0o700 });
        const allowedRoot = await realpath(this.configuredRoot);
        let sourceRoot = allowedRoot;
        for (const segment of this.relativeDirectory) {
            const next = join(sourceRoot, segment);
            try { await mkdir(next, { mode: 0o700 }); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            const info = await lstat(next);
            if (info.isSymbolicLink() || !info.isDirectory()) {
                throw new Error('本地存储源目录不能经过符号链接或非目录路径');
            }
            sourceRoot = next;
        }
        assertWithin(allowedRoot, sourceRoot);
        this.root = sourceRoot;
        return sourceRoot;
    }

    async ensureDirectoryKey(key) {
        const root = await this.getRoot();
        if (!key) return root;
        let current = root;
        for (const segment of key.split('/')) {
            const next = join(current, segment);
            try { await mkdir(next, { mode: 0o700 }); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            const info = await lstat(next);
            if (info.isSymbolicLink() || !info.isDirectory()) {
                throw new Error('本地存储路径不能经过符号链接或非目录路径');
            }
            current = next;
        }
        assertWithin(root, current);
        return current;
    }

    async resolveObjectKey(input) {
        const root = await this.getRoot();
        const key = toSafeStorageKey(String(input ?? ''));
        if (key === null || !key) throw new Error('本地存储对象路径无效');
        const target = resolve(root, ...key.split('/'));
        assertWithin(root, target, { allowRoot: false });
        return { root, key, target };
    }

    async resolveDirectoryPath(input = '/') {
        const root = await this.getRoot();
        const normalized = normalizeMountPath(typeof input === 'string' ? input : '/');
        if (normalized === null) throw new Error('本地存储目录路径不合法');
        const key = toSafeStorageKey(normalized);
        if (key && isInternalKey(key)) throw new Error('本地存储系统保留目录不能作为普通目录访问');
        const target = key ? resolve(root, ...key.split('/')) : root;
        assertWithin(root, target);
        return { root, key, target };
    }

    async resolveExistingPath(input, { directory = false } = {}) {
        const { root, key, target } = directory
            ? await this.resolveDirectoryPath(input)
            : await this.resolveObjectKey(input);
        if (!key && !directory) return null;
        const segments = key ? key.split('/') : [];
        let current = root;
        try {
            for (const segment of segments) {
                current = join(current, segment);
                const info = await lstat(current);
                if (info.isSymbolicLink()) throw new Error('本地存储不允许通过符号链接访问对象');
                if (current !== target && !info.isDirectory()) return null;
            }
            const info = await stat(current);
            if (directory ? !info.isDirectory() : !info.isFile()) return null;
            assertWithin(root, current, { allowRoot: directory });
            return { root, key, path: current, info };
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
        }
    }

    async prepareTarget(input) {
        const { root, key, target } = await this.resolveObjectKey(input);
        const parentKey = key.split('/').slice(0, -1).join('/');
        const parent = await this.ensureDirectoryKey(parentKey);
        const path = join(parent, basename(target));
        assertWithin(root, path, { allowRoot: false });
        return { root, key, path };
    }

    async putObject(key, body, contentType = 'application/octet-stream', { overwrite = true } = {}) {
        const target = await this.prepareTarget(key);
        const temporary = join(dirname(target.path), `.webdisk-upload-${crypto.randomUUID()}.tmp`);
        try {
            await pipeline(toNodeReadable(body), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
            if (overwrite) {
                await rename(temporary, target.path);
            } else {
                try {
                    await copyFile(temporary, target.path, fsConstants.COPYFILE_EXCL);
                } catch (error) {
                    if (error.code === 'EEXIST') throw new Error('远端已存在同名项目');
                    throw error;
                }
                await unlink(temporary);
            }
            return { fileId: target.key, thumbId: null };
        } catch (error) {
            await unlink(temporary).catch(() => {});
            throw error;
        }
    }

    async upload(file, fileName, contentType, userId, folderId, options = {}) {
        const key = options?.key || buildObjectKey(userId, folderId, fileName);
        return await this.putObject(key, file, contentType, { overwrite: options?.overwrite !== false });
    }

    async download(fileId, userId, options = {}) {
        const entry = await this.resolveExistingPath(fileId);
        if (!entry) throw new Error(`Local Download Error: 404 (${fileId})`);
        const { info, path } = entry;
        const range = byteRange(options.range, info.size);
        const headers = {
            'Accept-Ranges': 'bytes',
            'ETag': `W/\"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}\"`,
            'Last-Modified': info.mtime.toUTCString()
        };
        if (range?.invalid) {
            headers['Content-Range'] = `bytes */${info.size}`;
            return { stream: null, status: 416, contentType: null, headers };
        }
        if (range) {
            headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
            headers['Content-Length'] = String(range.end - range.start + 1);
        } else {
            headers['Content-Length'] = String(info.size);
        }
        return {
            stream: Readable.toWeb(createReadStream(path, range ? { start: range.start, end: range.end } : undefined)),
            status: range ? 206 : 200,
            contentType: MIME_TYPES.get(extname(path).toLowerCase()) || 'application/octet-stream',
            headers
        };
    }

    async head(fileId) {
        const entry = await this.resolveExistingPath(fileId);
        if (!entry) return null;
        return {
            size: Number(entry.info.size),
            contentType: MIME_TYPES.get(extname(entry.path).toLowerCase()) || 'application/octet-stream'
        };
    }

    async test() {
        const root = await this.getRoot();
        await access(root, fsConstants.R_OK | fsConstants.W_OK);
        return { ok: true, message: '本地存储目录可读写' };
    }

    async deleteObject(key) {
        const entry = await this.resolveExistingPath(key);
        if (!entry) return { removed: false };
        await unlink(entry.path);
        await this.removeEmptyParents(dirname(entry.path));
        return { removed: true };
    }

    async remove(files = [], folders = []) {
        const failures = [];
        for (const file of files || []) {
            if (!file?.file_id) continue;
            try {
                await this.deleteObject(file.file_id);
            } catch (error) {
                failures.push(`${file.file_id}: ${error.message}`);
            }
        }
        for (const folder of folders || []) {
            const rawPath = folder?.mount_path || folder?.remotePath || '';
            if (!rawPath) continue;
            const key = toSafeStorageKey(rawPath);
            if (!key || isInternalKey(key)) {
                failures.push(`${rawPath}: 本地存储目录路径无效`);
                continue;
            }
            try {
                await this.deleteDirectory(`/${key}`);
            } catch (error) {
                failures.push(`${rawPath}: ${error.message}`);
            }
        }
        if (failures.length) throw new Error(`本地存储删除失败：${failures.join('；')}`);
    }

    async removeEmptyParents(directory) {
        const root = await this.getRoot();
        let current = directory;
        while (current !== root) {
            assertWithin(root, current, { allowRoot: false });
            try {
                await rmdir(current);
            } catch (error) {
                if (error.code === 'ENOENT') {
                    current = dirname(current);
                    continue;
                }
                if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') break;
                throw error;
            }
            current = dirname(current);
        }
    }

    async copy(sourceKey, targetKey) {
        const source = await this.resolveExistingPath(sourceKey);
        if (!source) throw new Error(`Local Copy Error: source not found (${sourceKey})`);
        const target = await this.prepareTarget(targetKey);
        if (source.path === target.path) return { fileId: target.key, thumbId: null };
        const temporary = join(dirname(target.path), `.webdisk-copy-${crypto.randomUUID()}.tmp`);
        try {
            await copyFile(source.path, temporary, fsConstants.COPYFILE_EXCL);
            await rename(temporary, target.path);
        } catch (error) {
            await unlink(temporary).catch(() => {});
            throw error;
        }
        return { fileId: target.key, thumbId: null };
    }

    async moveObject(sourceKey, targetKey, { overwrite = false } = {}) {
        const source = await this.resolveExistingPath(sourceKey);
        if (!source) throw new Error(`Local Move Error: source not found (${sourceKey})`);
        const target = await this.prepareTarget(targetKey);
        if (source.path === target.path) return { fileId: target.key };
        if (!overwrite) {
            try {
                await copyFile(source.path, target.path, fsConstants.COPYFILE_EXCL);
            } catch (error) {
                if (error.code === 'EEXIST') throw new Error('远端已存在同名项目');
                throw error;
            }
            await unlink(source.path);
        } else {
            await rename(source.path, target.path);
        }
        await this.removeEmptyParents(dirname(source.path));
        return { fileId: target.key };
    }

    async moveDirectory(sourceKey, targetKey, { overwrite = false } = {}) {
        const source = await this.resolveExistingPath(sourceKey, { directory: true });
        if (!source || source.path === source.root) throw new Error('不能移动本地存储根目录');
        const targetLocation = await this.resolveDirectoryPath(targetKey);
        if (targetLocation.target === source.path) return { path: targetLocation.key };
        if (targetLocation.target.startsWith(`${source.path}${sep}`)) {
            throw new Error('不能将目录移动到自身子目录');
        }
        const targetParent = await this.ensureDirectoryKey(targetLocation.key.split('/').slice(0, -1).join('/'));
        const targetPath = join(targetParent, basename(targetLocation.target));
        assertWithin(source.root, targetPath, { allowRoot: false });
        if (!overwrite) {
            try {
                await access(targetPath);
                throw new Error('远端已存在同名目录');
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
        try {
            await rename(source.path, targetPath);
        } catch (error) {
            if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') throw new Error('远端已存在同名目录');
            throw error;
        }
        await this.removeEmptyParents(dirname(source.path));
        return { path: targetLocation.key };
    }

    async createDirectory(directory) {
        const target = await this.resolveDirectoryPath(directory);
        const actual = await this.ensureDirectoryKey(target.key);
        return { path: target.key ? `/${target.key}` : '/', info: await stat(actual) };
    }

    async deleteDirectory(directory) {
        const target = await this.resolveExistingPath(directory, { directory: true });
        if (!target) return { removed: false };
        if (target.path === target.root) throw new Error('不能删除本地存储源根目录');
        const segments = target.key.split('/');
        const parent = await this.resolveExistingPath(segments.slice(0, -1).join('/'), { directory: true });
        if (!parent) throw new Error('本地存储父目录不存在');
        await rm(target.path, { recursive: true, force: false });
        await this.removeEmptyParents(dirname(target.path));
        return { removed: true };
    }

    async listDirectory(directory = '/') {
        const target = await this.resolveExistingPath(directory, { directory: true });
        if (!target) throw new Error(`本地目录不存在：${directory}`);
        const entries = await readdir(target.path, { withFileTypes: true });
        const result = { folders: [], files: [] };
        for (const entry of entries) {
            if (entry.isSymbolicLink() || isTemporaryName(entry.name)) continue;
            const absolute = join(target.path, entry.name);
            const info = await stat(absolute);
            const key = [target.key, entry.name].filter(Boolean).join('/');
            if (!target.key && isInternalKey(key)) continue;
            const path = `/${key}`;
            if (info.isDirectory()) {
                result.folders.push({ name: entry.name, path, updatedAt: info.mtimeMs });
            } else if (info.isFile()) {
                result.files.push({
                    name: entry.name,
                    fileId: key,
                    size: Number(info.size),
                    contentType: MIME_TYPES.get(extname(entry.name).toLowerCase()) || 'application/octet-stream',
                    updatedAt: info.mtimeMs
                });
            }
        }
        result.folders.sort((a, b) => a.name.localeCompare(b.name));
        result.files.sort((a, b) => a.name.localeCompare(b.name));
        return result;
    }

    async list(prefix = '') {
        const { root, key, target } = await this.resolveDirectoryPath(prefix || '/');
        const files = [];
        let visitedDirectories = 0;
        const addFile = async (absolute, fileKey) => {
            if (isInternalKey(fileKey) || hasTemporarySegment(fileKey)) return;
            const info = await stat(absolute);
            if (!info.isFile()) return;
            files.push({ fileId: fileKey, size: Number(info.size), updatedAt: info.mtimeMs });
            if (files.length > MAX_FILES) throw new Error(`本地存储扫描超过 ${MAX_FILES} 个文件的安全上限`);
        };

        const visit = async (absolute, relativeKey) => {
            let info;
            try { info = await lstat(absolute); }
            catch (error) {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
                throw error;
            }
            if (info.isSymbolicLink()) return;
            if (info.isFile()) {
                await addFile(absolute, relativeKey || key);
                return;
            }
            if (!info.isDirectory()) return;
            visitedDirectories++;
            if (visitedDirectories > MAX_DIRECTORIES) {
                throw new Error(`本地存储扫描超过 ${MAX_DIRECTORIES} 个目录的安全上限`);
            }
            const entries = await readdir(absolute, { withFileTypes: true });
            for (const entry of entries) {
                const childKey = relativeKey ? `${relativeKey}/${entry.name}` : entry.name;
                if (isInternalKey(childKey) || isTemporaryName(entry.name)) continue;
                if (entry.isSymbolicLink()) continue;
                const childPath = join(absolute, entry.name);
                if (entry.isDirectory()) await visit(childPath, childKey);
                else if (entry.isFile()) await addFile(childPath, childKey);
            }
        };

        assertWithin(root, target);
        await visit(target, key);
        return files;
    }
}
