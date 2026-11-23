import { S3Storage } from './s3.js';
import { WebDAVStorage } from './webdav.js';
import { TelegramStorage } from './telegram.js';

/**
 * 存储后端工厂函数
 * 根据配置初始化对应的存储实例
 * @param {Object} config - 全局配置对象 (包含 s3, webdav, telegram, storageMode)
 * @param {Object} env - Cloudflare Worker 环境变量
 */
export function initStorage(config, env = {}) {
    switch (config.storageMode) {
        case 's3':
            if (!config.s3 || !config.s3.endpoint || !config.s3.bucketName) {
                throw new Error('S3 存储模式已启用，但配置不完整（endpoint / bucketName 必填）。');
            }
            return new S3Storage(config.s3);

        case 'webdav':
            if (!config.webdav || !config.webdav.endpoint) {
                throw new Error('WebDAV 存储模式已启用，但未填写 Endpoint。');
            }
            return new WebDAVStorage(config.webdav);

        case 'telegram': {
            // 只有配置里真正包含 botToken + chatId 时才使用配置；
            // 否则回退到环境变量（旧实现因 config.telegram 默认为 {} 而导致环境变量永远失效）
            const configured = config.telegram || {};
            const tgConfig = (configured.botToken && configured.chatId)
                ? configured
                : { botToken: env.TG_BOT_TOKEN, chatId: env.TG_CHAT_ID };

            if (!tgConfig.botToken || !tgConfig.chatId) {
                throw new Error('Telegram 存储模式已启用，但未找到 Bot Token 或 Chat ID（请检查环境变量 TG_BOT_TOKEN 和 TG_CHAT_ID）。');
            }
            return new TelegramStorage(tgConfig);
        }

        default:
            throw new Error(`未配置有效的存储模式 (当前: ${config.storageMode || '无'})。请进入管理后台配置 S3、WebDAV 或 Telegram 存储后端。`);
    }
}
