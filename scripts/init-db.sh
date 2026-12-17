#!/usr/bin/env sh
# POSIX Shell 数据库初始化包装脚本。
# 定位仓库根目录后通过 exec 调用 scripts/init-db.mjs 并透传全部命令行参数。
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec node "$ROOT_DIR/scripts/init-db.mjs" "$@"
