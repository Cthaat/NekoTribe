#!/usr/bin/env sh
# POSIX Shell 本地开发启动包装脚本。
# 定位仓库根目录后使用 exec 替换当前进程运行 scripts/startup.mjs dev，并原样透传所有参数。
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec node "$ROOT_DIR/scripts/startup.mjs" dev "$@"
