import { LocalStorage } from './local-storage.js';
import { registerNodeStorageFactory } from '../storage/index.js';

registerNodeStorageFactory('local', (config, env, sourceId) => {
    if (!env?.NODE_STORAGE_ROOT) {
        throw new Error('本地文件系统存储未配置 NODE_STORAGE_ROOT。');
    }
    return new LocalStorage({
        storageRoot: env.NODE_STORAGE_ROOT,
        directory: config?.directory,
        sourceId
    });
});
