// 前端冒烟测试公共工具：用 jsdom 加载 public/ 下的页面与脚本，注入假的 axios / 第三方库
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

export const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export function readPublic(file) {
    return fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
}

// 加载页面（不执行任何脚本），返回 window / document / 页面脚本 / 错误收集器
// 页面脚本 = 内联 <script> + 本地外链脚本（/admin.js 等）；第三方库（/vendor/）由调用方注入替身
export function boot(htmlFile, { url = 'http://localhost/' } = {}) {
    const raw = readPublic(htmlFile);
    // 本地外链脚本按出现顺序读入文件内容
    const localScripts = [...raw.matchAll(/<script[^>]*\bsrc=["']\/(?!vendor\/)([^"']+)["'][^>]*><\/script>/g)]
        .map(m => readPublic(m[1]));
    const html = raw.replace(/<script[^>]*src=[^>]*><\/script>/g, '');
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);

    const virtualConsole = new VirtualConsole();
    const errors = [];
    virtualConsole.on('jsdomError', (e) => {
        // jsdom 不实现真实导航：<a download> 点击会报 Not implemented，属于环境限制
        if (/Not implemented: navigation/.test(e.message)) return;
        errors.push('jsdomError: ' + (e.stack || e.message));
    });
    virtualConsole.on('error', (...args) => errors.push('console.error: ' + args.join(' ')));

    const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
    const { window } = dom;

    // 第三方库替身
    window.qrcode = () => ({ addData() {}, make() {}, createSvgTag: () => '<svg id="qr"></svg>' });
    window.hljs = {
        getLanguage: () => true,
        highlight: (text) => ({ value: String(text).replace(/</g, '&lt;') }),
        highlightAuto: (text) => ({ value: String(text) })
    };
    window.marked = { parse: (text) => `<p>${text}</p>` };
    window.DOMPurify = { sanitize: (html) => html };

    // jsdom 不实现对话框：统一自动确认
    window.confirm = () => true;

    return { window, document: window.document, inline: [...inline, ...localScripts], errors };
}

// 假 axios：routes 的键为 "GET /path"（不含查询串），值可为响应对象或 (url, config) => 响应对象；GET 会传入 Axios config。
export function stubAxios(window, routes, calls) {
    const lookup = (method, url, config) => {
        const key = `${method} ${url.split('?')[0]}`;
        if (!(key in routes)) throw new Error(`unexpected ${method} ${url}`);
        const value = routes[key];
        return typeof value === 'function' ? value(url, config) : value;
    };
    window.axios = {
        get: async (url, config) => { calls.push(['GET', url]); return lookup('GET', url, config); },
        post: async (url, body) => { calls.push(['POST', url, body]); return lookup('POST', url); },
        delete: async (url) => { calls.push(['DELETE', url]); return lookup('DELETE', url); }
    };
}
