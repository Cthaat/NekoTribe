# Windows PowerShell 生产启动包装脚本。
# 将可选的 `-Compose` 开关转换为 `--compose`，委托 `scripts/startup.mjs start` 统一编排并透传退出码。
param([switch]$Compose)
$ErrorActionPreference = 'Stop'
$Arguments = @((Join-Path $PSScriptRoot 'startup.mjs'), 'start')
if ($Compose) { $Arguments += '--compose' }
& node @Arguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
