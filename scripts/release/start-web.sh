#!/usr/bin/env sh
# Flutter Web 发布包内置的 POSIX Shell 本地预览启动入口（打包后重命名为 start.sh）。
# 切换至发布目录并以 exec 启动同级 serve-web.mjs，完整透传命令行参数（如 --port）。
set -eu
# 清空 CDPATH 防止外部环境变量改变 cd 目标，保证始终定位到脚本所在发布目录。
CDPATH= cd -- "$(dirname -- "$0")"
exec node serve-web.mjs "$@"
