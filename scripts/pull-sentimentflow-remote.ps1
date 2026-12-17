# SentimentFlow 遗留服务栈远程镜像分层检查与拉取辅助脚本（Windows PowerShell）。
# 核心流程：解析 Compose 配置（启用 `sentimentflow-legacy` profile）收集目标服务镜像 ->
# 查询远端 Manifest 并打印各层体积估算 -> 可选提前退出（`-InspectOnly`）、以明文进度强制拉取，或无重建直接启动（`-Up`）。
param(
  [string]$ComposeFile = 'docker-compose.yml',
  [string[]]$Services = @('app', 'sentimentflow', 'sentimentflow-frontend'),
  [switch]$InspectOnly,
  [switch]$Up
)

$ErrorActionPreference = 'Stop'

$RootDir = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $RootDir

$ComposePath = Join-Path $RootDir $ComposeFile
if (-not (Test-Path $ComposePath)) {
  throw "Compose file not found: $ComposePath"
}

# 统一封装 Docker CLI 调用，在子进程返回非零退出码时立即中断脚本。
function Invoke-Docker {
  param([string[]]$DockerArgs)

  & docker @DockerArgs
  if ($LASTEXITCODE -ne 0) {
    throw "docker $($DockerArgs -join ' ') failed with exit code $LASTEXITCODE"
  }
}

# 从 `docker compose config --format json` 解析出的对象中定位指定服务配置，不存在时报错。
function Get-ServiceConfig {
  param(
    [object]$Config,
    [string]$ServiceName
  )

  $property = $Config.services.PSObject.Properties[$ServiceName]
  if (-not $property) {
    throw "Service not found in ${ComposeFile}: $ServiceName"
  }

  return $property.Value
}

# 展示单个远端镜像的层数、总下载体积（MB）及各层摘要；若为多架构索引则优先挑选 `linux/amd64` 清单。
function Show-ImageLayers {
  param([string]$Image)

  Write-Host ""
  Write-Host "Inspecting remote image: $Image"

  $manifest = Get-RemoteManifest -Image $Image

  # 处理 OCI Image Index / Docker Manifest List：优先匹配 linux/amd64，缺失时回退到首项。
  if ($manifest.manifests) {
    $platformManifest = @($manifest.manifests) |
      Where-Object { $_.platform.os -eq 'linux' -and $_.platform.architecture -eq 'amd64' } |
      Select-Object -First 1

    if (-not $platformManifest) {
      $platformManifest = @($manifest.manifests) | Select-Object -First 1
    }

    $manifest = Get-RemoteManifest -Image $Image -Reference $platformManifest.digest
  }

  $layers = @($manifest.layers)
  $totalBytes = ($layers | Measure-Object -Property size -Sum).Sum

  Write-Host ("  layers: {0}" -f $layers.Count)
  Write-Host ("  total:  {0:n2} MB" -f ($totalBytes / 1MB))

  $index = 1
  foreach ($layer in $layers) {
    Write-Host ("  layer {0,2}: {1,9:n2} MB  {2}" -f $index, ($layer.size / 1MB), $layer.digest)
    $index++
  }
}

# 获取远端镜像 Manifest：
# - 对 `ghcr.io` 镜像直接走 Registry HTTP v2 接口并匿名申请 pull Token，绕开本地 Docker 客户端兼容性差异；
# - 对其他镜像仓库回退调用 `docker manifest inspect`。
function Get-RemoteManifest {
  param(
    [string]$Image,
    [string]$Reference
  )

  # 非 GHCR 镜像回退至本地 Docker CLI 检视。
  if ($Image -notmatch '^ghcr\.io/(.+?)(?::([^:@]+))?(?:@(.+))?$') {
    $manifestJson = docker manifest inspect $Image
    if ($LASTEXITCODE -ne 0) {
      throw "docker manifest inspect failed for $Image"
    }
    return $manifestJson | ConvertFrom-Json
  }

  $repository = $Matches[1]
  $tag = $Matches[2]
  $digest = $Matches[3]

  # 未显式传入 Reference（如二阶段查子 manifest digest）时，按 digest > tag > latest 优先级确定引用。
  if (-not $Reference) {
    if ($digest) {
      $Reference = $digest
    }
    elseif ($tag) {
      $Reference = $tag
    }
    else {
      $Reference = 'latest'
    }
  }

  $tokenUri = "https://ghcr.io/token?scope=repository:${repository}:pull"
  $token = (Invoke-RestMethod -Uri $tokenUri).token
  $headers = @{
    Authorization = "Bearer $token"
    Accept = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
  }

  return Invoke-RestMethod -Headers $headers -Uri "https://ghcr.io/v2/$repository/manifests/$Reference"
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw 'Docker CLI was not found in PATH.'
}

# 渲染最终生效的 Compose 配置 JSON 并提取目标服务的去重镜像列表。
$configJson = docker compose -f $ComposePath --profile sentimentflow-legacy config --format json
if ($LASTEXITCODE -ne 0) {
  throw "docker compose config failed for $ComposeFile"
}

$config = $configJson | ConvertFrom-Json
$images = New-Object System.Collections.Generic.List[string]

foreach ($service in $Services) {
  $serviceConfig = Get-ServiceConfig -Config $config -ServiceName $service
  if (-not $serviceConfig.image) {
    Write-Host "Skipping $service because it has no image."
    continue
  }

  if (-not $images.Contains($serviceConfig.image)) {
    $images.Add($serviceConfig.image)
  }
}

Write-Host "Remote images to pull from ${ComposeFile}:"
foreach ($image in $images) {
  Write-Host "  - $image"
}

foreach ($image in $images) {
  Show-ImageLayers -Image $image
}

# 仅检查模式下打印完远端分层信息即退出，不执行拉取或启动。
if ($InspectOnly) {
  return
}

Write-Host ""
Write-Host 'Starting pull with plain progress.'
Write-Host 'If another terminal is already running docker compose up/pull for the same backend image, stop it first; Docker may wait on the existing pull without printing layer progress.'

# 强制开启明文进度输出并按 `always` 策略拉取最新远程镜像。
$env:COMPOSE_PROGRESS = 'plain'
$pullArgs = @('compose', '--progress', 'plain', '-f', $ComposePath, '--profile', 'sentimentflow-legacy', 'pull', '--policy', 'always') + $Services
Invoke-Docker -DockerArgs $pullArgs

# 显式指定 `-Up` 时在拉取后直接以 `--pull never --no-build` 后台启动，避免重复访问远端或触发本地构建。
if ($Up) {
  Write-Host ""
  Write-Host 'Starting stack without pulling again.'
  $upArgs = @('compose', '-f', $ComposePath, '--profile', 'sentimentflow-legacy', 'up', '-d', '--pull', 'never', '--no-build')
  Invoke-Docker -DockerArgs $upArgs
}
