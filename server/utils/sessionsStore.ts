// 本地 JSON 文件会话存储模块（开发/演示环境使用 `temp/sessions.json` 持久化）：
// 为每个用户惰性生成示例登录会话，支持按 token 后缀识别当前设备、吊销单条会话以及注销除当前设备外的全部会话。
import { promises as fs } from 'fs';
import path from 'path';

/**
 * 简易文件存储的会话管理（开发/演示用）
 * - 以 userId 分桶保存各自的会话列表
 * - tokenSuffix：用来标记“当前设备”，来源于 token 后 6 位
 * - 生产环境应替换为数据库持久化
 */

const STORE_PATH = path.resolve(
  process.cwd(),
  'temp',
  'sessions.json'
);

/** 单条设备登录会话结构，其中 `tokenSuffix` 用于标识当前请求对应的设备。 */
export interface UserSession {
  id: string;
  userId: number;
  device: string;
  ip: string;
  userAgent: string;
  location?: string;
  createdAt: string;
  lastAccessedAt: string;
  tokenSuffix?: string;
}

interface StoreShape {
  [userId: string]: UserSession[];
}

/** 读取本地会话存储文件；文件不存在或解析失败时自动创建目录并初始化为空对象。 */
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

/** 将完整会话映射表以格式化 JSON 写回本地存储文件。 */
async function saveStore(store: StoreShape) {
  await fs.writeFile(
    STORE_PATH,
    JSON.stringify(store, null, 2),
    'utf-8'
  );
}

/** 为首次访问的用户构造 3 条跨端示例会话，并优先将首条关联至当前 `tokenSuffix`。 */
function seedForUser(
  userId: number,
  tokenSuffix?: string
): UserSession[] {
  // 生成 3 条示例会话数据，便于前端展示
  const now = Date.now();
  const mk = (
    i: number,
    extra: Partial<UserSession> = {}
  ): UserSession => ({
    id: `sess_${userId}_${i}`,
    userId,
    device:
      i === 0
        ? 'This device'
        : i === 1
          ? 'Windows • Chrome'
          : 'iPhone • Safari',
    ip:
      i === 2
        ? '240e:3b1:abcd:1::123'
        : `192.168.1.${100 + i}`,
    userAgent:
      i === 0
        ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/127'
        : 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    location: i === 2 ? 'IPv6/Unknown' : 'Local',
    createdAt: new Date(
      now - 1000 * 60 * 60 * 24 * (7 - i)
    ).toISOString(),
    lastAccessedAt: new Date(
      now - 1000 * 60 * (20 * i)
    ).toISOString(),
    ...extra
  });
  const current = mk(0);
  const list: UserSession[] = [current, mk(1), mk(2)];
  if (tokenSuffix) current.tokenSuffix = tokenSuffix;
  return list;
}

/**
 * 获取指定用户的全部会话列表：
 * 首次访问自动写入种子会话；若调用方提供 `tokenSuffix` 且现有列表无匹配设备，则回填至首条会话。
 */
export async function getSessions(options: {
  userId: number;
  tokenSuffix?: string;
}) {
  const store = await ensureStore();
  let sessions = store[options.userId];
  if (!sessions) {
    sessions = seedForUser(
      options.userId,
      options.tokenSuffix
    );
    store[options.userId] = sessions;
    await saveStore(store);
  }
  // 如果传入 tokenSuffix，但现有列表没有，则把第一条标记为当前
  if (options.tokenSuffix) {
    const has = sessions.some(
      s => s.tokenSuffix === options.tokenSuffix
    );
    const firstSession = sessions[0];
    if (!has && firstSession) {
      firstSession.tokenSuffix =
        options.tokenSuffix;
      await saveStore(store);
    }
  }
  return sessions;
}

/**
 * 按 `sessionId` 吊销指定用户的单条会话并落盘；目标会话不存在时抛出 404。
 */
export async function revokeSession(
  userId: number,
  sessionId: string
) {
  const store = await ensureStore();
  const list = store[userId] || [];
  const idx = list.findIndex(s => s.id === sessionId);
  if (idx === -1)
    throw createError({
      statusCode: 404,
      statusMessage: 'Session not found'
    });
  list.splice(idx, 1);
  store[userId] = list;
  await saveStore(store);
}

/**
 * 注销指定用户除当前设备（`tokenSuffix` 匹配项）之外的全部会话；未传入 `tokenSuffix` 时清空所有会话。
 */
export async function revokeAllExcept(
  userId: number,
  tokenSuffix?: string
) {
  const store = await ensureStore();
  const list = store[userId] || [];
  store[userId] = tokenSuffix
    ? list.filter(s => s.tokenSuffix === tokenSuffix)
    : [];
  await saveStore(store);
}
