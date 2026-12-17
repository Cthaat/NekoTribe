// NekoTribe Nuxt 一键开发与启动编排模块。
// 由 `scripts/start.ps1`、`scripts/start.sh` 及开发启动脚本统一调用：自动补建缺失的 `.env`，
// 并按 `dev`（可选拉起依赖容器 + 锁文件安装 + `yarn dev`）或 `start`（`docker compose` 全栈或 `yarn start`）顺序执行。
import { spawnSync } from 'node:child_process';
import { copyFileSync, constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 按指定模式（`dev` / `start`）校验受支持的最小开关集合并执行启动流程。
 * 参数 `run` 允许单测注入替身函数以验证调用序列而不实际拉起 Docker/Yarn。
 */
export function startApplication({ root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), mode, args = [], run = spawnSync } = {}) {
  if (!['dev', 'start'].includes(mode)) throw new Error('Expected dev or start.');
  // 严格限制高阶包装器可接收的标志，避免任意参数被误拼入子命令。
  const allowed = mode === 'dev' ? '--dependencies' : '--compose';
  if (args.some(arg => arg !== allowed)) throw new Error(`Only ${allowed} is supported; use yarn directly for application options.`);
  // 仅当 `.env` 不存在时以独占方式从 `.env.example` 初始化，已有本地配置绝不覆盖。
  try { copyFileSync(resolve(root, '.env.example'), resolve(root, '.env'), constants.COPYFILE_EXCL); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  // 同步执行外部命令并强制检查零退出码；Windows 下 `yarn` 为 `.cmd` 批处理，经受控的 `cmd.exe /d /s /c` 调用。
  function checked(command, commandArgs) {
    // Only fixed, internally defined Yarn arguments enter cmd.exe on Windows.
    const windowsYarn = run === spawnSync && process.platform === 'win32' && command === 'yarn';
    const result = run(windowsYarn ? 'cmd.exe' : command, windowsYarn ? ['/d', '/s', '/c', `yarn ${commandArgs.join(' ')}`] : commandArgs, { cwd: root, stdio: 'inherit', windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`${command} failed; startup stopped.`);
  }
  if (mode === 'dev') {
    if (args.includes('--dependencies')) checked('docker', ['compose', 'up', '-d', 'redis', 'oracle19c']);
    checked('yarn', ['install', '--frozen-lockfile']);
    checked('yarn', ['dev']);
  } else if (args.includes('--compose')) {
    checked('docker', ['compose', 'up', '-d', '--build']);
    checked('docker', ['compose', 'ps']);
  } else checked('yarn', ['start']);
}

// 仅在直接作为 CLI 脚本执行时解析位置参数。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { startApplication({ mode: process.argv[2], args: process.argv.slice(3) }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
