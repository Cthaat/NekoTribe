#!/usr/bin/env sh
# 源码工作树根目录 POSIX Shell 快捷启动脚本。
# 解析当前项目绝对目录后，通过 exec 委托 scripts/start-native.mjs 自动识别后端并透传全部命令行参数。
set -eu
# 清空 CDPATH 并解析脚本所在项目根目录，确保从任意工作目录调用均能精确定位启动器脚本。
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# 使用 exec 替换当前进程，避免多余的子 shell 阻断信号传递与退出码回传。
exec node "$project_dir/scripts/start-native.mjs" "$@"
