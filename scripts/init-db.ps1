# Windows PowerShell 数据库初始化包装脚本。
# 直接调用同目录下的 scripts/init-db.mjs 并透传全部命令行参数与底层进程退出码。
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'init-db.mjs') @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
