#!/usr/bin/env sh
# 原生后端源码工作树 POSIX Shell 启动入口。
# 定位脚本所在的原生后端根目录，并通过 exec 将控制权与参数移交给 scripts/start-native.mjs。
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$project_dir/scripts/start-native.mjs" "$@"
