# Windows PowerShell 本地开发启动包装脚本。
# 委托 scripts/startup.mjs 以 dev 模式启动服务，支持通过 -Dependencies 一并启动本地依赖容器。
param([switch]$Dependencies)
$ErrorActionPreference = 'Stop'
# 拼装 Node 启动参数，并在指定 -Dependencies 时透传 --dependencies 选项
$Arguments = @((Join-Path $PSScriptRoot 'startup.mjs'), 'dev')
if ($Dependencies) { $Arguments += '--dependencies' }
& node @Arguments
# 严格透传底层 Node 进程退出码
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
