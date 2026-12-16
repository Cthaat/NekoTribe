// 用户个人设置本地 JSON 文件存储模块（开发/演示环境持久化至 `temp/user-settings.json`）：
// 管理双因素认证、登录提醒、主页隐私与推送/邮件通知偏好，为首次访问用户填充默认配置并支持局部合并更新。
import { promises as fs } from 'fs';
import path from 'path';

const STORE_PATH = path.resolve(
  process.cwd(),
  'temp',
  'user-settings.json'
);

/**
 * 用户设置文件存储（开发/演示用）
 * - 提供默认值
 * - 支持按 userId 获取/更新（合并 patch）
 */
export interface UserSettings {
  userId: number;
  twoFactorEnabled: boolean;
  loginAlerts: boolean;
  // privacy
  profile_visibility: 'public' | 'private';
  show_online_status: boolean;
  allow_dm_from_strangers: boolean;
  // notifications
  push_notification_enabled: boolean;
  email_notification_enabled: boolean;
}

interface StoreShape {
  [userId: string]: UserSettings;
}

/** 读取本地设置存储文件；文件缺失或解析失败时自动建目录并初始化为空对象。 */
async function ensureStore(): Promise<StoreShape> {
  try {
    const data = await fs.readFile(STORE_PATH, 'utf-8');
    return JSON.parse(data);
  } catch {
    try {
      await fs.mkdir(path.dirname(STORE_PATH), {
        recursive: true
      });
    } catch {}
    const empty: StoreShape = {};
    await fs.writeFile(
      STORE_PATH,
      JSON.stringify(empty, null, 2),
      'utf-8'
    );
    return empty;
  }
}

/** 将完整用户设置映射表格式化写回本地 JSON 文件。 */
async function saveStore(store: StoreShape) {
  await fs.writeFile(
    STORE_PATH,
    JSON.stringify(store, null, 2),
    'utf-8'
  );
}

/** 生成新用户的安全、隐私与通知默认设置快照。 */
function defaults(userId: number): UserSettings {
  // 新用户默认配置
  return {
    userId,
    twoFactorEnabled: false,
    loginAlerts: true,
    profile_visibility: 'public',
    show_online_status: true,
    allow_dm_from_strangers: false,
    push_notification_enabled: true,
    email_notification_enabled: true
  };
}

/** 获取指定用户的配置；若尚未初始化则写入默认配置并落盘返回。 */
export async function getUserSettings(
  userId: number
): Promise<UserSettings> {
  const store = await ensureStore();
  if (!store[userId]) {
    store[userId] = defaults(userId);
    await saveStore(store);
  }
  return store[userId];
}

/**
 * 以浅合并方式局部更新用户配置并持久化；末尾显式覆写 `userId` 防止 `patch` 篡改归属用户。
 */
export async function updateUserSettings(
  userId: number,
  patch: Partial<UserSettings>
): Promise<UserSettings> {
  // 合并更新：以现有配置为基，覆盖 patch 字段
  const store = await ensureStore();
  const current = store[userId] || defaults(userId);
  const merged = { ...current, ...patch, userId };
  store[userId] = merged;
  await saveStore(store);
  return merged;
}
