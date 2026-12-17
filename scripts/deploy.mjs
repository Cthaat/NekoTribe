/**
 * Docker Compose 部署规划与执行脚本。
 * 统一封装 source/image/external/dependencies 四种部署模式及生命周期动作，
 * 负责环境解析、外部依赖地址可达性校验、命令参数拼装与脱敏输出。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeEnvironment } from './runtime-env.mjs';

// 部署模式到对应 docker-compose 编排文件的映射及允许的动作白名单
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const files = {
  source: 'docker-compose.local.yml',
  image: 'docker-compose.yml',
  external: 'docker-compose.external.yml',
  dependencies: 'docker-compose.local.yml'
};
const actions = new Set(['plan', 'up', 'stop', 'status', 'logs', 'build', 'init-db', 'migrate-db']);

/**
 * 校验部署模式、动作与环境配置，并生成完整的 Docker Compose 命令参数及子进程环境变量。
 * 该函数仅执行只读配置检查与命令构造，不会产生容器副作用。
 */
// Planning reads configuration only; execution requires an explicit action.
export function planDeployment({ root = projectRoot, action = 'plan', mode = 'source', envFile = '.env', project, env = process.env } = {}) {
  if (!Object.hasOwn(files, mode) || !actions.has(action)) throw new Error('Use plan/up/stop/status/logs/build/init-db/migrate-db and source/image/external/dependencies.');
  const environmentPath = resolve(root, envFile);
  let parsed;
  try { parsed = parseEnv(readFileSync(environmentPath, 'utf8')); }
  catch { throw new Error('Environment file is missing or unreadable. Copy .env.example and configure it first.'); }
  // 进程环境变量优先级高于 .env 文件，经运行时环境解析器统一补齐默认值与映射
  const values = resolveRuntimeEnvironment({ ...parsed, ...env }, 'start');
  const projectName = project ?? values.COMPOSE_PROJECT_NAME ?? 'nekotribe';
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectName)) throw new Error('Compose project must use lowercase letters, digits, underscores or hyphens.');
  // image/dependencies 模式不构建源码镜像；external 模式的外部数据库不由本脚本初始化
  if (action === 'build' && ['image', 'dependencies'].includes(mode)) throw new Error('This mode has no application source build; use source or external.');
  if (action === 'init-db' && mode === 'external') throw new Error('External dependencies are managed externally; no database initialization is provided.');
  // external 模式下容器无法通过容器内回环地址访问宿主机或外部 Oracle/Redis，提前阻断误配置
  if (mode === 'external' && ['up', 'build', 'migrate-db'].includes(action)) {
    const runtime = resolveRuntimeEnvironment(values, 'start');
    const oracleHost = runtime.NUXT_ORACLE_HOST?.trim();
    if (!oracleHost || ['localhost', '127.0.0.1', '::1'].includes(oracleHost.toLowerCase())) {
      throw new Error('External Oracle must use an address reachable from the container, such as host.docker.internal or a database hostname.');
    }
    const redisUrl = runtime.NUXT_REDIS_URL?.trim();
    let redisHost = runtime.NUXT_REDIS_HOST?.trim();
    if (redisUrl) {
      try { redisHost = new URL(redisUrl).hostname; }
      catch { throw new Error('Redis URL is invalid.'); }
    }
    if (!redisHost || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(redisHost.toLowerCase())) {
      throw new Error('External Redis must use an address reachable from the container.');
    }
  }
  // dependencies 模式仅操作基础依赖服务，其余模式操作 compose 文件内全量服务
  const base = ['compose', '--project-directory', root, '--env-file', environmentPath, '-p', projectName, '-f', resolve(root, files[mode])];
  const services = mode === 'dependencies' ? ['redis', 'oracle19c'] : [];
  const commands = {
    plan: [],
    up: [...base, 'up', '-d', ...(mode === 'source' || mode === 'external' ? ['--build'] : []), ...services],
    stop: [...base, 'stop', ...services],
    status: [...base, 'ps', ...services],
    logs: [...base, 'logs', '--tail', '100', '-f', ...services],
    build: [...base, 'build', 'app'],
    'init-db': [...base, 'run', '--rm', '-e', 'DB_INIT_ALLOW_EMPTY=true', 'db-init'],
    'migrate-db': [...base, 'run', '--rm', '--no-deps', ...(mode !== 'image' ? ['--build'] : []), '--entrypoint', 'node', 'app', 'scripts/migrate-db.mjs', '--apply']
  };
  return { mode, action, project: projectName, envFile: environmentPath, composeFile: files[mode], args: commands[action], ...(action === 'plan' ? { preview: ['docker', ...commands.up] } : {}), childEnv: { ...values, ENV_FILE: environmentPath } };
}

/** 执行部署计划（plan 模式仅返回预览参数），并在返回前剔除包含敏感凭据的 childEnv。 */
export function deploy(options = {}, run = spawnSync) {
  const plan = planDeployment(options);
  if (plan.action !== 'plan') {
    const result = run('docker', plan.args, { cwd: options.root ?? projectRoot, env: plan.childEnv, stdio: 'inherit', windowsHide: true });
    if (result.error || result.status !== 0) throw new Error('Deployment command failed. Check Docker, configuration and dependencies.');
  }
  // Never return or print private environment values.
  const { childEnv, ...publicPlan } = plan;
  return publicPlan;
}

/** 解析部署 CLI 参数：首参为动作（默认 plan），后续成对解析不可重复的 --mode/--env/--project。 */
export function parseDeploymentArgs(args) {
  const [action = 'plan', ...rest] = args;
  const options = { action };
  const names = { '--mode': 'mode', '--env': 'envFile', '--project': 'project' };
  const seen = new Set();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    if (!Object.hasOwn(names, key) || !rest[index + 1] || seen.has(key)) throw new Error('Expected --mode, --env or --project followed by a value, once each.');
    seen.add(key);
    options[names[key]] = rest[index + 1];
  }
  return options;
}

// 作为独立 CLI 执行时运行部署并输出脱敏后的计划结果 JSON
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(deploy(parseDeploymentArgs(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
