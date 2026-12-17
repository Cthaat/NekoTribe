// Nuxt 开发（`dev`）与生产（`start`）统一启动入口。
// 负责将工作目录切换至项目根、加载默认或 `--dotenv` 指定的环境文件、通过 `./runtime-env.mjs` 统一新旧变量别名与校验令牌有效期，
// 再按模式分别移交 `@nuxt/cli/cli`（开发）或直接加载已构建的 `.output/server/index.mjs`（生产）。
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { resolveRuntimeEnvironment, sessionLifetimes } from './runtime-env.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// 固定工作目录为项目/发布包根目录，确保相对路径的 `.env` 与 `.output/server/index.mjs` 解析一致。
process.chdir(root);
const [mode = 'dev', ...args] = process.argv.slice(2);
if (!['dev', 'start'].includes(mode)) {
  throw new Error('Expected dev or start. Build with yarn build first.');
}
const dotenvIndex = args.indexOf('--dotenv');
if (dotenvIndex >= 0 && !args[dotenvIndex + 1]) {
  throw new Error('--dotenv requires a file path');
}
// 默认 `.env` 缺失时允许纯环境变量启动；但显式传入 `--dotenv` 且文件不存在时立即报错。
const dotenv = resolve(root, dotenvIndex >= 0 ? args[dotenvIndex + 1] : '.env');
if (existsSync(dotenv)) loadEnvFile(dotenv);
else if (dotenvIndex >= 0) throw new Error('The requested environment file does not exist');
// 同步 `NUXT_*` 与无前缀历史环境变量并前置校验会话令牌 TTL 合法性，再写回 `process.env`。
const runtimeEnv = resolveRuntimeEnvironment(process.env, mode);
sessionLifetimes(runtimeEnv);
Object.assign(process.env, runtimeEnv);

if (mode === 'dev') {
  // 重写 `process.argv` 让 `@nuxt/cli/cli` 接收原生 `dev` 子命令及透传参数。
  process.argv = [process.argv[0], process.argv[1], 'dev', ...args];
  await import('@nuxt/cli/cli');
} else {
  // 生产模式仅接受 `--dotenv`，其余如 HOST/PORT 必须通过环境变量配置，防止 CLI 参数被静默忽略。
  const remaining = dotenvIndex >= 0
    ? args.filter((_, index) => index !== dotenvIndex && index !== dotenvIndex + 1)
    : args;
  if (remaining.length) throw new Error('For production set HOST/PORT in the environment; only --dotenv is accepted.');
  const entry = resolve(root, '.output/server/index.mjs');
  if (!existsSync(entry)) throw new Error('Build output is missing. Run yarn build first.');
  await import(pathToFileURL(entry).href);
}
