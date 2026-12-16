// 服务端存储配置解析模块：从环境变量读取后端类型、本地根目录及公开/CDN URL，
// 并对路径与基础 URL 执行安全规范化，供存储门面、各 StorageProvider 及删除守卫复用。
// 核心不变量：公开路径前缀不可为纯斜杠或协议相对路径，公开/CDN 基础 URL 不得包含认证凭据。
import path from 'node:path';
import type { StorageConfig, StorageType } from './types';

const DEFAULT_STORAGE_ROOT = './storage';
const DEFAULT_STORAGE_PUBLIC_BASE = '/storage';

// 读取并裁剪环境变量；缺失或仅含空白字符时统一返回 undefined。
function envValue(key: string): string | undefined {
  const value = process.env[key];
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// 规范化公开访问路径前缀，确保单前导斜杠且无尾斜杠。
// 拒绝纯斜杠或以 `//` 开头的值，防止拼接相对路径时演变为协议相对 URL。
function normalizePublicBasePath(value: string): string {
  const slashValue = value.replace(/\\/g, '/');
  if (/^\/+$/u.test(slashValue) || slashValue.startsWith('//')) {
    throw new Error('Invalid public storage base path');
  }
  const normalized = value
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');

  if (!normalized.startsWith('/')) {
    return `/${normalized}`;
  }

  return normalized || DEFAULT_STORAGE_PUBLIC_BASE;
}

// 将配置的存储根目录（或默认值）解析为基于当前工作目录的绝对路径。
function resolvePathOrDefault(
  input: string | undefined,
  fallback: string
): string {
  const value = input ?? fallback;
  return path.isAbsolute(value)
    ? value
    : path.resolve(process.cwd(), value);
}

// 规范化公开/CDN 基础 URL：去除尾斜杠，并拒绝包含用户名或密码的 URL 以防凭据泄露。
function normalizeBaseUrl(
  value: string | undefined
): string | null {
  if (!value) {
    return null;
  }

  let parsed: URL | null = null;
  try { parsed = new URL(value); } catch { /* Existing invalid-URL behavior remains at use time. */ }
  if (parsed?.username || parsed?.password) {
    throw new Error('Public storage base URL must not contain credentials');
  }
  return value.replace(/\/+$/, '');
}

// 汇总环境变量生成运行时 StorageConfig。
// STORAGE_TYPE 仅显式为 's3' 时启用 S3 后端，其余值均回退为本地存储；
// 根目录优先读取 STORAGE_PATH，兼容历史环境变量 STORAGE_ROOT_DIR。
export function getStorageConfig(): StorageConfig {
  const typeValue = envValue('STORAGE_TYPE');
  const type: StorageType =
    typeValue === 's3' ? 's3' : 'local';
  const storageRootInput =
    envValue('STORAGE_PATH') ||
    envValue('STORAGE_ROOT_DIR');
  const rootPath = resolvePathOrDefault(
    storageRootInput,
    DEFAULT_STORAGE_ROOT
  );

  return {
    type,
    rootPath,
    publicBasePath: normalizePublicBasePath(
      envValue('STORAGE_PUBLIC_BASE') ||
        DEFAULT_STORAGE_PUBLIC_BASE
    ),
    publicBaseUrl: normalizeBaseUrl(envValue('BASE_URL')),
    cdnBaseUrl: normalizeBaseUrl(
      envValue('STORAGE_CDN_BASE_URL')
    )
  };
}
