import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import '../src/node/storage.js';
import { clearStorageCache, getStorageById } from '../src/storage/index.js';
import { LocalStorage } from '../src/node/local-storage.js';

async function makeTempDirectory(t) {
    const directory = await mkdtemp(join(tmpdir(), 'webdisk-local-storage-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

async function readStream(stream) {
    return await new Response(stream).text();
}

test('Node local source factory confines per-source directories and implements object storage operations', async t => {
    clearStorageCache();
    t.after(clearStorageCache);
    const directory = await makeTempDirectory(t);
    const storageRoot = join(directory, 'storage-root');
    const env = { NODE_STORAGE_ROOT: storageRoot };
    const config = {
        storages: [{ id: 'local-test', type: 'local', name: 'Local test', config: { directory: 'team/docs' } }]
    };
    const storage = getStorageById('local-test', config, env);
    assert.equal(storage, getStorageById('local-test', config, env), 'source instances are cached');
    assert.deepEqual(await storage.test(), { ok: true, message: '本地存储目录可读写' });
    assert.equal(storage.root, join(storageRoot, 'team', 'docs'));

    const uploaded = await storage.putObject('7/3/greeting.txt', new Blob(['hello local world'], { type: 'text/plain' }), 'text/plain');
    assert.deepEqual(uploaded, { fileId: '7/3/greeting.txt', thumbId: null });
    assert.deepEqual(await storage.head(uploaded.fileId), { size: 17, contentType: 'text/plain; charset=utf-8' });

    const partial = await storage.download(uploaded.fileId, 7, { range: 'bytes=6-10' });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['Content-Range'], 'bytes 6-10/17');
    assert.equal(await readStream(partial.stream), 'local');
    const invalidRange = await storage.download(uploaded.fileId, 7, { range: 'bytes=99-' });
    assert.equal(invalidRange.status, 416);
    assert.equal(invalidRange.headers['Content-Range'], 'bytes */17');

    await assert.rejects(
        storage.putObject(uploaded.fileId, 'replacement', 'text/plain', { overwrite: false }),
        /远端已存在同名项目/
    );
    await storage.copy(uploaded.fileId, '7/4/copy.txt');
    await storage.moveObject('7/4/copy.txt', '7/4/moved.txt');
    assert.equal(await readFile(join(storage.root, '7', '4', 'moved.txt'), 'utf8'), 'hello local world');
    assert.deepEqual((await storage.list('7/')).map(file => file.fileId).sort(), [
        '7/3/greeting.txt', '7/4/moved.txt'
    ]);
    assert.deepEqual((await storage.listDirectory('/7/4')).files.map(file => file.name), ['moved.txt']);

    await storage.copy(uploaded.fileId, '.webdisk-versions/7/file/version.txt');
    await storage.copy(uploaded.fileId, '.webdisk-trash/7/file/trash.txt');
    assert.ok(!(await storage.list('')).some(file => file.fileId.startsWith('.webdisk-')),
        'private versions and trash objects are hidden from normal scans');
    assert.ok(!(await storage.listDirectory('/')).folders.some(folder => folder.name.startsWith('.webdisk-')),
        'private directories are hidden from directory browsing');
    await assert.rejects(storage.listDirectory('/.webdisk-versions'), /保留目录/);

    await storage.createDirectory('/browse/deep');
    await storage.putObject('browse/deep/notes.txt', 'directory content', 'text/plain');
    await storage.moveDirectory('browse/deep', 'browse/renamed');
    assert.deepEqual((await storage.listDirectory('browse')).folders.map(folder => folder.name), ['renamed']);
    assert.equal(await readFile(join(storage.root, 'browse', 'renamed', 'notes.txt'), 'utf8'), 'directory content');
    await storage.deleteDirectory('browse');
    assert.deepEqual(await storage.listDirectory('browse').catch(() => null), null);
    await assert.rejects(storage.deleteDirectory('/'), /不能删除本地存储源根目录/);

    await storage.createDirectory('/remove-tree/nested');
    await storage.putObject('remove-tree/nested/file.txt', 'folder cleanup', 'text/plain');
    await storage.remove([], [{ mount_path: '/remove-tree' }], 7);
    await assert.rejects(storage.listDirectory('/remove-tree'), /本地目录不存在/);

    await storage.remove([{ file_id: uploaded.fileId }], [], 7);
    assert.equal(await storage.head(uploaded.fileId), null);
    assert.equal(await storage.deleteObject('.webdisk-versions/7/file/version.txt').then(result => result.removed), true);
    await storage.deleteObject('.webdisk-trash/7/file/trash.txt');

    const isolatedSource = getStorageById('local-other', {
        storages: [{ id: 'local-other', type: 'local', name: 'Other local', config: {} }]
    }, env);
    await isolatedSource.test();
    assert.notEqual(isolatedSource.root, storage.root, 'sources without a custom subdirectory get isolated roots');
});

test('Node local adapter rejects traversal, absolute paths, and symbolic-link escapes', async t => {
    const directory = await makeTempDirectory(t);
    const storageRoot = join(directory, 'storage-root');
    const outsideDirectory = join(directory, 'outside');
    await mkdir(outsideDirectory, { recursive: true });
    const outsideFile = join(outsideDirectory, 'secret.txt');
    await writeFile(outsideFile, 'outside secret');

    for (const unsafeDirectory of ['../outside', '/tmp/outside', 'C:\\outside', 'nested/../../outside', '.']) {
        assert.throws(() => new LocalStorage({
            storageRoot,
            directory: unsafeDirectory,
            sourceId: 'escape'
        }), /相对路径|不能包含 \.\.|不能直接使用/);
    }

    const storage = new LocalStorage({ storageRoot, directory: 'safe', sourceId: 'safe-source' });
    await storage.test();
    await assert.rejects(storage.download('../outside/secret.txt'), /无效|越界/);
    await assert.rejects(storage.putObject('%252e%252e/escape.txt', 'blocked'), /无效|越界/);

    await symlink(outsideFile, join(storage.root, 'escape.txt'));
    await symlink(outsideDirectory, join(storage.root, 'linked-directory'));
    await assert.rejects(storage.download('escape.txt'), /符号链接/);
    await assert.rejects(storage.download('linked-directory/secret.txt'), /符号链接/);
    await assert.rejects(storage.putObject('linked-directory/new.txt', 'blocked'), /符号链接/);
    assert.deepEqual(await storage.list(''), [], 'recursive scans skip symlinks rather than traversing them');
    assert.deepEqual((await storage.listDirectory('/')).files, []);
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside secret');

    const rootEscape = new LocalStorage({ storageRoot, directory: 'linked-root/child', sourceId: 'unsafe-root' });
    await symlink(outsideDirectory, join(storageRoot, 'linked-root'));
    await assert.rejects(rootEscape.test(), /符号链接/);
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside secret');
});
