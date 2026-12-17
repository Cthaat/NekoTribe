#!/usr/bin/env sh
# Nuxt 生产发布包 POSIX Shell 启动入口。
# 切入发布包根目录，先执行完整性校验与依赖符号链接还原，再通过 exec 启动 Nuxt 生产服务以正确接收退出信号。
set -eu
# 清空 CDPATH 防止切换目录偏离发布包根目录。
CDPATH= cd -- "$(dirname -- "$0")"
node scripts/package-nuxt.mjs --prepare .
exec node scripts/run-nuxt.mjs start "$@"
