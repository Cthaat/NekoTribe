// 本文件负责加载并校验未读汇总模块使用的实时审核员白名单策略。
// 核心不变量：必须从共享绝对路径文件实时读取（禁止缓存启动期副本），且名单内每个账号均须属于本地允许的审核员集合，
// 防止多实例间审核员策略漂移导致未读待审工单数泄露或不一致。

import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { moderationAdminAccounts } from './moderation';

// The deployment supplies its live moderation allowlist via an atomically
// replaced, coherently shared file. Never reuse an instance's startup copy.
/**
 * 实时读取 `NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE` 中的逗号分隔审核员账号，
 * 校验其为本地 `moderationAdminAccounts()` 的子集后，返回去重排序后的 JSON 数组字符串（供 SQL `JSON_TABLE` 与缓存键使用）。
 */
export async function unreadModerators(): Promise<string> {
  const path = process.env.NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE;
  if (!path || !isAbsolute(path)) throw Error('Unread policy unavailable');
  const csv = await readFile(path, 'utf8');
  const accounts = csv.split(',').map(account => account.trim().toLowerCase()).filter(Boolean);
  const local = moderationAdminAccounts();
  // 若共享策略包含本实例未授权的账号，主动 fail-closed 报错拒绝继续采样
  if (accounts.some(account => !local.has(account))) throw Error('Unread policy mismatch');
  // 去重并按字典序规整，保证下游缓存键与 SQL 绑定输入稳定一致
  return JSON.stringify([...new Set(accounts)].sort());
}
