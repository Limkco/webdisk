import test from 'node:test';
import assert from 'node:assert/strict';
import { createZipStream } from '../src/zip.js';

async function collect(stream) {
    const chunks = [];
    const reader = stream.getReader();
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) return Buffer.concat(chunks);
            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }
}

test('ZIP guards entry count and aggregate uncompressed size before starting a stream', () => {
    assert.throws(() => createZipStream(Array.from({ length: 65_536 }, () => ({})), {}, 1), /文件数量超过 ZIP 上限/);
    assert.throws(() => createZipStream([{ size: 0x1_0000_0000 }], {}, 1), /打包内容超过 4 GB/);
});

test('ZIP falls back to storage for falsy resolvers and normalizes timestamps outside DOS range', async () => {
    let downloads = 0;
    const storage = { async download() { downloads++; return { stream: new Blob(['x']).stream() }; } };
    const zip = await collect(createZipStream([
        { zipPath: 'pre-1980.txt', size: 1, date: Date.UTC(1970, 0, 1) + 1, file_id: 'a' },
        { zipPath: 'post-2107.txt', size: 1, date: Date.UTC(2200, 0, 1), file_id: 'b' },
        { zipPath: 'invalid-date.txt', size: 1, date: Number.MAX_VALUE, file_id: 'c' }
    ], storage, 1, () => null));
    assert.equal(downloads, 3);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const firstNameLength = zip.readUInt16LE(26);
    const firstEnd = 30 + firstNameLength + 1 + 16;
    assert.equal(zip.readUInt16LE(12), ((1980 - 1980) << 9) | (1 << 5) | 1);
    assert.equal(zip.readUInt32LE(firstEnd), 0x04034b50);
    const secondNameLength = zip.readUInt16LE(firstEnd + 26);
    const secondEnd = firstEnd + 30 + secondNameLength + 1 + 16;
    assert.equal(zip.readUInt16LE(firstEnd + 12), ((2107 - 1980) << 9) | (1 << 5) | 1);
    assert.equal(zip.readUInt32LE(secondEnd), 0x04034b50);
    assert.equal(zip.readUInt16LE(secondEnd + 12), ((1980 - 1980) << 9) | (1 << 5) | 1);
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
});

test('ZIP aborts the stream when a stored file cannot be downloaded or read', async t => {
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    t.after(() => { console.error = originalError; });

    const stream = createZipStream([{ zipPath: 'broken.bin', size: 1, file_id: 'missing' }], {
        async download() { throw new Error('backend offline'); }
    }, 1);
    await assert.rejects(collect(stream), /打包失败：无法读取 broken\.bin/);
    assert.equal(errors.length, 1);
    assert.match(errors[0][0], /Failed to zip file broken\.bin/);
    assert.match(errors[0][1].message, /backend offline/);
});
