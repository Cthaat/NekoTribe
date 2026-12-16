#!/usr/bin/env sh
# 源码目录 POSIX 快捷启动脚本。
# 定位仓库根目录后通过 exec 直接拉起 scripts/start-native.mjs，透传参数、终止信号与进程退出码。
set -eu
# 清空 CDPATH 并解析脚本所在目录的规范化绝对路径，避免受调用者当前工作目录影响。
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# 使用 exec 原地替换为 Node 进程，确保容器或进程管理器发出的信号直接送达后端。
exec node "$project_dir/scripts/start-native.mjs" "$@"
