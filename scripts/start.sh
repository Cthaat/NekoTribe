#!/usr/bin/env sh
# POSIX Shell 生产启动包装脚本。
# 解析仓库根目录并通过 exec 移交 `scripts/startup.mjs start`，透传所有命令行选项与系统信号。
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec node "$ROOT_DIR/scripts/startup.mjs" start "$@"
