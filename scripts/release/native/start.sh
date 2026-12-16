#!/usr/bin/env sh
# 原生发布包 POSIX Shell 启动器（由 package-native.mjs 打包至发布目录根目录）。
# 先切换到发布包所在目录并执行清单与 SHA-256 完整性校验，通过后以 exec 交给 start-native.mjs 接管进程与信号。
set -eu
# 清空 CDPATH 避免相对目录解析受外部环境变量干扰，确保后续命令在发布包目录内执行。
CDPATH= cd -- "$(dirname -- "$0")"
# 启动前强制校验 native-package.json 清单、哈希与二进制目标平台，防篡改或损坏包运行。
node package-native.mjs --verify .
# 使用 exec 替换当前 shell 进程并透传全部参数，保证 SIGTERM/SIGINT 信号直接送达 Node 与后端子进程。
exec node start-native.mjs "$@"
