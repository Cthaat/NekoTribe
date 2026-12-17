#!/usr/bin/env sh
# 原生后端发布包 POSIX Shell 启动入口。
# 切入发布包所在目录，先校验清单与 SHA-256 完整性，再通过 exec 替换为 start-native.mjs 进程以透传系统信号。
set -eu
# 清空 CDPATH 避免受调用者环境干扰，固定以脚本所在目录作为工作目录。
CDPATH= cd -- "$(dirname -- "$0")"
node package-native.mjs --verify .
exec node start-native.mjs "$@"
