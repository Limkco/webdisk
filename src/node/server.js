import { webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createNodeBindings } from './platform.js';
import './storage.js';

// Keep the worker application's Web Crypto APIs available in the standalone Node runtime.
if (typeof globalThis.crypto === 'undefined') {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const HOP_BY_HOP_HEADERS = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
    'transfer-encoding', 'upgrade'
]);

function makeExecutionContext() {
    const pending = new Set();
    return {
        waitUntil(promise) {
            let task;
            task = Promise.resolve(promise)
                .catch(error => console.error('[Node background task] Failed:', error))
                .finally(() => pending.delete(task));
            pending.add(task);
        },
        async drain() {
            await Promise.allSettled([...pending]);
        }
    };
}

function toFetchRequest(incoming, fallbackHost, trustProxy) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
        if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
        if (Array.isArray(value)) {
            for (const entry of value) headers.append(name, entry);
        } else {
            headers.set(name, value);
        }
    }

    // Never trust client-supplied Cloudflare headers in a self-hosted process. When
    // a trusted reverse proxy is configured, it must overwrite X-Forwarded-For,
    // X-Forwarded-Host, and X-Forwarded-Proto.
    headers.delete('cf-connecting-ip');
    if (!trustProxy) headers.delete('x-forwarded-for');
    if (!trustProxy || !headers.has('x-forwarded-for')) {
        if (incoming.socket.remoteAddress) headers.set('cf-connecting-ip', incoming.socket.remoteAddress);
    }

    const requestedProto = trustProxy ? String(incoming.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() : '';
    const forwardedProto = requestedProto === 'http' || requestedProto === 'https' ? requestedProto : '';
    const protocol = forwardedProto || (incoming.socket.encrypted ? 'https' : 'http');
    const forwardedHost = trustProxy
        ? String(incoming.headers['x-forwarded-host'] || '').split(',')[0].trim()
        : '';
    const authority = forwardedHost || incoming.headers.host || fallbackHost;
    const url = new URL(incoming.url || '/', `${protocol}://${authority}`);
    const method = String(incoming.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = hasBody ? Readable.toWeb(incoming) : undefined;
    const init = { method, headers };
    if (body) {
        init.body = body;
        init.duplex = 'half';
    }
    return new Request(url, init);
}

function writeFetchResponse(response, outgoing) {
    outgoing.statusCode = response.status;
    if (response.statusText) outgoing.statusMessage = response.statusText;

    const headers = response.headers;
    headers.forEach((value, name) => {
        if (name.toLowerCase() !== 'set-cookie') outgoing.setHeader(name, value);
    });
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    if (cookies.length > 0) outgoing.setHeader('set-cookie', cookies);
    else {
        const cookie = headers.get('set-cookie');
        if (cookie) outgoing.setHeader('set-cookie', cookie);
    }

    if (!response.body) {
        outgoing.end();
        return;
    }
    const body = Readable.fromWeb(response.body);
    body.on('error', error => {
        console.error('[Node] Response stream failed:', error);
        if (!outgoing.destroyed) outgoing.destroy(error);
    });
    body.pipe(outgoing);
}

function schedulerIntervalFrom(env, explicitInterval) {
    if (explicitInterval !== undefined) return Math.max(0, Number(explicitInterval) || 0);
    const configured = env.NODE_SCHEDULE_INTERVAL_MS;
    if (configured === '0' || String(configured).toLowerCase() === 'off') return 0;
    const parsed = Number(configured);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 60 * 60 * 1000;
}

/**
 * Create the standalone Node HTTP server without listening yet. This is exported
 * so tests and process managers can choose their own host/port and lifecycle.
 */
export async function createNodeServer({
    env = process.env,
    host = env.HOST || '0.0.0.0',
    port = Number(env.PORT) || 8100,
    dataDirectory,
    databasePath,
    assetsDirectory,
    schedulerIntervalMs
} = {}) {
    const bindings = await createNodeBindings({ env, dataDirectory, databasePath, assetsDirectory });
    let worker;
    try {
        ({ default: worker } = await import('../worker.js'));
    } catch (error) {
        bindings.close();
        throw error;
    }

    const activeContexts = new Set();
    const drainContext = (context) => {
        activeContexts.add(context);
        void context.drain().finally(() => activeContexts.delete(context));
    };

    const server = createServer((incoming, outgoing) => {
        void (async () => {
            const context = makeExecutionContext();
            activeContexts.add(context);
            try {
                const request = toFetchRequest(incoming, `${host}:${port}`, String(env.NODE_TRUST_PROXY).toLowerCase() === 'true');
                const response = await worker.fetch(request, bindings.env, context);
                writeFetchResponse(response, outgoing);
            } catch (error) {
                console.error('[Node] Request failed:', error);
                if (outgoing.headersSent || outgoing.destroyed) {
                    outgoing.destroy(error);
                    return;
                }
                outgoing.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                outgoing.end(JSON.stringify({ success: false, message: 'Internal Server Error' }));
            } finally {
                drainContext(context);
            }
        })();
    });

    const interval = schedulerIntervalFrom(env, schedulerIntervalMs);
    let scheduler = null;
    if (interval > 0 && typeof worker.scheduled === 'function') {
        scheduler = setInterval(() => {
            const context = makeExecutionContext();
            activeContexts.add(context);
            Promise.resolve(worker.scheduled({ cron: '0 * * * *', scheduledTime: new Date() }, bindings.env, context))
                .catch(error => console.error('[Node scheduler] Failed:', error))
                .finally(() => drainContext(context));
        }, interval);
        scheduler.unref();
    }

    return {
        server,
        env: bindings.env,
        async listen(listenPort = port, listenHost = host) {
            await new Promise((resolveListen, rejectListen) => {
                const onError = error => {
                    server.off('listening', onListening);
                    rejectListen(error);
                };
                const onListening = () => {
                    server.off('error', onError);
                    resolveListen();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(listenPort, listenHost);
            });
            return server.address();
        },
        async close() {
            if (scheduler) clearInterval(scheduler);
            if (server.listening) {
                await new Promise((resolveClose, rejectClose) => {
                    server.close(error => error ? rejectClose(error) : resolveClose());
                });
            }
            await Promise.allSettled([...activeContexts].map(context => context.drain()));
            bindings.close();
        }
    };
}

async function main() {
    const application = await createNodeServer();
    const address = await application.listen();
    const printableAddress = typeof address === 'object' && address
        ? `${address.address}:${address.port}`
        : String(address);
    console.log(`[Node] Webdisk listening on ${printableAddress}`);
    console.log(`[Node] SQLite database: ${resolve(process.env.NODE_DB_PATH || `${process.env.NODE_DATA_DIR || 'data'}/webdisk.sqlite`)}`);

    let shuttingDown = false;
    const shutdown = async signal => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[Node] Received ${signal}; shutting down...`);
        try {
            await application.close();
            process.exitCode = 0;
        } catch (error) {
            console.error('[Node] Shutdown failed:', error);
            process.exitCode = 1;
        }
    };
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    main().catch(error => {
        console.error('[Node] Startup failed:', error);
        process.exitCode = 1;
    });
}
