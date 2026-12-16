// Nitro 最前置启动校验插件（前缀 00-）。
// 在服务端接收任何业务请求前执行 sessionLifetimes，校验访问令牌与刷新令牌过期时长等环境变量/runtimeConfig 的合法性，失败时立即阻断启动。
import { defineNitroPlugin, useRuntimeConfig } from '#imports';
import { sessionLifetimes } from '../../scripts/runtime-env.mjs';

export default defineNitroPlugin(() => {
  sessionLifetimes(process.env, useRuntimeConfig());
});
