#!/usr/bin/env sh
# POSIX 原生发布包启动入口脚本。
# 开启严格错误中止模式，切入发布包目录先校验文件完整性，再以 exec 原地拉起 start-native.mjs 以透传信号与退出码。
set -eu
# 清空 CDPATH 避免环境变量干扰目录切换，定位至发布包根目录。
CDPATH= cd -- "$(dirname -- "$0")"
# 启动前校验发布包清单哈希与二进制平台架构，失败时由 set -e 立即中止。
node package-native.mjs --verify .
# 使用 exec 替换当前 shell 进程，确保 SIGTERM/SIGINT 直接送达后端启动器。
exec node start-native.mjs "$@"
