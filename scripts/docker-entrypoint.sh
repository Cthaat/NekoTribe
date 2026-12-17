#!/usr/bin/env sh
# Docker 应用容器启动入口脚本。
# 在拉起主应用进程前确保本地存储目录与临时目录已创建，再以 exec 交出 PID 1 以便正常接收容器停止信号。
set -eu

# 优先使用环境变量指定的存储根路径，未配置时回落至容器默认目录 /app/storage
STORAGE_ROOT=${STORAGE_PATH:-/app/storage}

mkdir -p \
  "$STORAGE_ROOT" \
  "$STORAGE_ROOT/temp"

# 替换当前 Shell 进程启动容器主命令
exec "$@"
