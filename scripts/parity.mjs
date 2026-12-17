#!/usr/bin/env node
// 跨后端（Nuxt / Go / Rust）契约与共享文件一致性检查及同步 CLI。
// 委托 `./lib/parity.mjs` 执行 `check`（常规检查）、`release`（发布级严格校验）或 `sync-shared`（同步共享资产），
// 并将结构化报告以 JSON 输出至标准输出，供本地开发与 CI 门禁消费。
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { checkParity, syncSharedFiles } from './lib/parity.mjs';

try {
  const args = process.argv.slice(2);
  const command = args.shift();
  // 子命令白名单校验，防止未知操作静默跳过。
  if (!['check', 'release', 'sync-shared'].includes(command)) {
    throw new Error('Usage: node scripts/parity.mjs check|release [--workspace-root PATH], or sync-shared --workspace-root PATH --shared FILE [--shared FILE]...');
  }
  let workspaceRoot;
  const paths = [];
  // 逐对解析 `--option value` 参数：`--workspace-root` 仅允许指定一次，`--shared` 仅在 `sync-shared` 模式下可重复传入。
  while (args.length) {
    const option = args.shift();
    const value = args.shift();
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
    if (option === '--workspace-root' && !workspaceRoot) workspaceRoot = resolve(value);
    else if (command === 'sync-shared' && option === '--shared') paths.push(value);
    else throw new Error(`Unexpected argument: ${option}`);
  }
  const projectRoot = fileURLToPath(new URL('../', import.meta.url));
  // 按子命令分派共享文件同步或契约一致性校验，并将结果输出为单行 JSON。
  const report = command === 'sync-shared'
    ? syncSharedFiles({ projectRoot, workspaceRoot, paths })
    : checkParity({ projectRoot, workspaceRoot, release: command === 'release' });
  console.log(JSON.stringify({ command, ...report }));
} catch (error) {
  console.error(`parity: ${error instanceof Error ? error.message : 'check failed'}`);
  process.exitCode = 1;
}
