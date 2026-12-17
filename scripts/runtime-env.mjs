// Nuxt 服务端运行时环境变量规范化与会话令牌有效期校验模块。
// 被 `scripts/run-nuxt.mjs` 在启动前调用，确保无前缀旧配置与 `NUXT_*` 规范变量双向互通，并在服务监听前拦截非法 TTL 配置。
// Keep legacy .env names usable when a previously built server is moved.
export const runtimeAliases = {
  ACCESS_SECRET: 'NUXT_ACCESS_SECRET',
  ACCESS_EXPIRES_IN: 'NUXT_ACCESS_EXPIRES_IN',
  REFRESH_SECRET: 'NUXT_REFRESH_SECRET',
  REFRESH_EXPIRES_IN: 'NUXT_REFRESH_EXPIRES_IN',
  COOKIE_SECURE: 'NUXT_COOKIE_SECURE',
  ORACLE_HOST: 'NUXT_ORACLE_HOST',
  ORACLE_PORT: 'NUXT_ORACLE_PORT',
  ORACLE_SID: 'NUXT_ORACLE_SID',
  ORACLE_SERVICE_NAME: 'NUXT_ORACLE_SERVICE_NAME',
  ORACLE_USER: 'NUXT_ORACLE_USER',
  ORACLE_PASSWORD: 'NUXT_ORACLE_PASSWORD',
  ORACLE_POOL_MIN: 'NUXT_ORACLE_POOL_MIN',
  ORACLE_POOL_MAX: 'NUXT_ORACLE_POOL_MAX',
  ORACLE_POOL_INCREMENT: 'NUXT_ORACLE_POOL_INCREMENT',
  REDIS_URL: 'NUXT_REDIS_URL',
  REDIS_HOST: 'NUXT_REDIS_HOST',
  REDIS_PORT: 'NUXT_REDIS_PORT',
  REDIS_DB: 'NUXT_REDIS_DB',
  REDIS_PASSWORD: 'NUXT_REDIS_PASSWORD',
  SMTP_HOST: 'NUXT_SMTP_HOST',
  SMTP_PORT: 'NUXT_SMTP_PORT',
  SMTP_USER: 'NUXT_SMTP_USER',
  SMTP_PASS: 'NUXT_SMTP_PASS',
  NLS_LANG: 'NUXT_NLS_LANG'
};

// 解析并校验访问令牌（access）与刷新令牌（refresh）的有效期（单位：秒）。
// 读取优先级：`NITRO_*` > `NUXT_*` > 无前缀旧键 > `runtime` 兜底值 > 内置默认（900s / 30d）。
// 约束：必须为 1..2147483647 范围内的正整数，且刷新令牌有效期必须严格大于访问令牌。
/** @param {NodeJS.ProcessEnv} env
 * @param {{ accessExpiresIn?: unknown, refreshExpiresIn?: unknown }} [runtime]
 */
export function sessionLifetimes(env, runtime = {}) {
  // 受限为 32 位有符号整型最大值（INT32_MAX），与定时器/Cookie Max-Age 上限对齐。
  const maxSeconds = 2147483647;
  const read = (/** @type {unknown} */ value) => {
    const raw = typeof value === 'string'
      ? value.replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '')
      : value;
    const seconds = typeof raw === 'string' && /^\+?[0-9]+$/.test(raw)
      ? Number(raw)
      : raw;
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > maxSeconds) {
      throw Error('Invalid token lifetime. Use positive integer seconds up to 2147483647.');
    }
    return seconds;
  };
  const accessSeconds = read(env.NITRO_ACCESS_EXPIRES_IN ?? env.NUXT_ACCESS_EXPIRES_IN ??
    env.ACCESS_EXPIRES_IN ?? runtime.accessExpiresIn ?? 900);
  const refreshSeconds = read(env.NITRO_REFRESH_EXPIRES_IN ?? env.NUXT_REFRESH_EXPIRES_IN ??
    env.REFRESH_EXPIRES_IN ?? runtime.refreshExpiresIn ?? 2592000);
  if (refreshSeconds <= accessSeconds) {
    throw Error('Invalid token lifetime. Refresh must outlast access.');
  }
  return {accessSeconds,refreshSeconds};
}

/**
 * 克隆输入环境变量，完成旧键与 `NUXT_*` 规范键的双向对齐，并依据运行模式强制设定 `NODE_ENV` 与 `NUXT_NODE_ENV`。
 */
export function resolveRuntimeEnvironment(input, mode) {
  const env = { ...input };
  for (const [legacy, canonical] of Object.entries(runtimeAliases)) {
    // Explicit NUXT_* settings win, including an intentionally empty value.
    if (env[canonical] !== undefined) env[legacy] = env[canonical];
    else if (env[legacy] !== undefined) env[canonical] = env[legacy];
  }
  env.NODE_ENV = mode === 'dev' ? 'development' : 'production';
  env.NUXT_NODE_ENV = env.NODE_ENV;
  return env;
}
