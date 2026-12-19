// 极简 S3 替身（不校验签名）：PUT / HEAD / GET(Range) / DELETE / ListObjectsV2
// 供多存储源、直传等测试共用
import http from 'node:http';

export function startFakeS3({ cors = false } = {}) {
    const objects = new Map();
    const requests = [];
    let nextPutTruncation = null;
    let dropNextPutResponse = false;
    const corsHeaders = (req) => {
        if (!cors || !req.headers.origin) return {};
        const allowOrigin = typeof cors === 'object' && cors.allowOrigin
            ? cors.allowOrigin
            : (cors === true ? req.headers.origin : '*');
        return {
            'Access-Control-Allow-Origin': allowOrigin,
            'Access-Control-Allow-Methods': 'GET, HEAD, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'content-type',
            'Access-Control-Expose-Headers': 'ETag, Content-Length',
            'Access-Control-Max-Age': '600',
            'Vary': 'Origin'
        };
    };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url, 'http://localhost');
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });

            if (req.method === 'OPTIONS') {
                const headers = corsHeaders(req);
                if (!cors) { res.writeHead(403); res.end(); return; }
                res.writeHead(204, headers);
                res.end();
                return;
            }

            if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
                const prefix = url.searchParams.get('prefix') || '';
                const maxKeys = Number(url.searchParams.get('max-keys') || 1000);
                const items = [...objects.entries()]
                    .filter(([key]) => key.startsWith(prefix))
                    .slice(0, maxKeys)
                    .map(([key, obj]) => `<Contents><Key>${key}</Key><Size>${obj.body.length}</Size><LastModified>${new Date().toISOString()}</LastModified></Contents>`)
                    .join('');
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
                return;
            }

            const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
            if (req.method === 'PUT') {
                if (req.headers['if-none-match'] === '*' && objects.has(key)) {
                    res.writeHead(412);
                    res.end();
                    return;
                }
                const storedBody = nextPutTruncation === null
                    ? body
                    : body.subarray(0, Math.min(body.length, nextPutTruncation));
                nextPutTruncation = null;
                objects.set(key, { body: storedBody, type: req.headers['content-type'] || 'application/octet-stream' });
                if (dropNextPutResponse) {
                    dropNextPutResponse = false;
                    res.destroy();
                    return;
                }
                res.writeHead(200, { ETag: '"fake-etag"', ...corsHeaders(req) });
                res.end();
                return;
            }
            if (req.method === 'HEAD') {
                const obj = objects.get(key);
                if (!obj) { res.writeHead(404); res.end(); return; }
                res.writeHead(200, { 'Content-Type': obj.type, 'Content-Length': obj.body.length, ETag: '"fake-etag"' });
                res.end();
                return;
            }
            if (req.method === 'GET') {
                const obj = objects.get(key);
                if (!obj) { res.writeHead(404); res.end(); return; }
                const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
                if (match) {
                    const start = match[1] === '' ? Math.max(0, obj.body.length - Number(match[2])) : Number(match[1]);
                    const end = match[1] !== '' && match[2] !== '' ? Math.min(Number(match[2]), obj.body.length - 1) : obj.body.length - 1;
                    const part = obj.body.subarray(start, end + 1);
                    res.writeHead(206, {
                        'Content-Type': obj.type,
                        'Content-Length': part.length,
                        'Content-Range': `bytes ${start}-${end}/${obj.body.length}`
                    });
                    res.end(part);
                    return;
                }
                res.writeHead(200, { 'Content-Type': obj.type, 'Content-Length': obj.body.length, ETag: '"fake-etag"' });
                res.end(obj.body);
                return;
            }
            if (req.method === 'DELETE') {
                objects.delete(key);
                res.writeHead(204);
                res.end();
                return;
            }
            res.writeHead(405);
            res.end();
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({
                server,
                objects,
                requests,
                endpoint: `http://127.0.0.1:${server.address().port}`,
                truncateNextPut(byteLength) {
                    if (!Number.isSafeInteger(byteLength) || byteLength < 0) throw new TypeError('invalid truncation length');
                    nextPutTruncation = byteLength;
                },
                dropNextPutResponse() { dropNextPutResponse = true; }
            });
        });
    });
}
