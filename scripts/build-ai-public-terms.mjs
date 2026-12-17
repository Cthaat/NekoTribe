// AI 公开服务条款与技能维护运行时的发版预打包脚本：
// 调用 buildTermsMaintenanceBundle 将维护逻辑打包为 `.output/server/ai-terms-maintenance.cjs`，
// 供构建产物镜像在无源码与 TypeScript 编译环境时由 maintenance 脚本直接加载执行。
import {resolve} from 'node:path';
import {buildTermsMaintenanceBundle} from './lib/ai-public-terms-build.mjs';
await buildTermsMaintenanceBundle({outfile:resolve('.output/server/ai-terms-maintenance.cjs')});
