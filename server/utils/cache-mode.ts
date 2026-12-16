/**
 * API 响应缓存运行模式与进程纪元标识。
 * 供 `api-cache.ts` 读取：仅在所有写请求均经过当前 Nuxt 失效器的单后端模式下启用缓存，
 * 并通过进程级随机纪元隔离不同部署/重启周期，防止复用缓存关闭期间被其他后端改过的旧数据。
 */
import { randomUUID } from 'node:crypto';

// Cached results are safe only when all writes pass through Nuxt's invalidator.
// Keep each process's cache identity separate from previous deployments, since
// other backends may have modified shared data while caching was disabled.
/** 是否处于单后端缓存安全模式（需显式配置 `NEKO_CACHE_MODE=single-backend`） */
export const singleBackendCacheEnabled = process.env.NEKO_CACHE_MODE === 'single-backend';
/** 进程启动时生成的唯一缓存纪元，并入所有响应缓存键哈希以隔离历史进程残留键 */
export const cacheProcessEpoch = randomUUID();
