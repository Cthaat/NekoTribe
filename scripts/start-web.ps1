# Windows 开发环境启动 Flutter Web 本地开发服务器（127.0.0.1:30004）的 PowerShell 脚本。
# 由仓库根目录 `start-web.cmd` 调用，负责校验 Flutter SDK、依赖状态、端点配置与端口占用，
# 再通过 `--dart-define` 注入构建期默认端点并启动 `flutter run -d web-server`。

$ErrorActionPreference = 'Stop'
try {
    # 切换至项目根目录，并预检 Flutter 命令与 `flutter pub get` 生成的依赖清单。
    Set-Location (Split-Path $PSScriptRoot -Parent)
    $flutter = Get-Command flutter -ErrorAction SilentlyContinue
    if (-not $flutter) { throw 'Flutter SDK missing. Install Flutter and add its bin directory to PATH.' }
    if (-not (Test-Path '.dart_tool/package_config.json')) {
        throw 'Dependencies missing. Run flutter pub get in this project first (network access may be needed).'
    }

    # 读取应用默认端点配置；若环境变量显式指定了 API_BASE_URL，则置空默认 WS/Storage，
    # 使应用按新 API 源自动派生它们（除非用户同时单独覆盖了对应环境变量）。
    $defaults = (Get-Content 'assets/config/app_config.json' -Raw -Encoding UTF8 | ConvertFrom-Json).defaults
    $deriveOrigin = [bool]$env:API_BASE_URL
    $endpoints = @{
        API_BASE_URL = $defaults.apiBaseUrl
        WS_BASE_URL = if ($deriveOrigin) { '' } else { $defaults.wsBaseUrl }
        STORAGE_BASE_URL = if ($deriveOrigin) { '' } else { $defaults.storageBaseUrl }
    }
    # 叠加环境变量覆盖并逐项校验绝对基址格式（协议白名单、非空主机、非 0 端口、无凭据/查询/片段）。
    foreach ($name in @('API_BASE_URL', 'WS_BASE_URL', 'STORAGE_BASE_URL')) {
        $override = [Environment]::GetEnvironmentVariable($name)
        if ($override) { $endpoints[$name] = $override }
        if ($name -ne 'API_BASE_URL' -and -not $endpoints[$name]) { continue }
        [Uri]$uri = $null
        $schemes = if ($name -eq 'WS_BASE_URL') { @('ws', 'wss') } else { @('http', 'https') }
        $address = [string]$endpoints[$name]
        if ($address -match '[\\\s?#]' -or $address -notmatch '^[a-z]+://[^/]+' -or
            $address -match '^[a-z]+://[^/]*@' -or
            -not [Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$uri) -or
            $uri.Scheme -notin $schemes -or -not $uri.Host -or $uri.Port -eq 0) {
            throw "$name must be an absolute base URL without credentials, query, or fragment."
        }
    }

    # 尝试短暂监听 127.0.0.1:30004 预检端口是否空闲，避免 Flutter 启动后才因端口冲突报错。
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 30004)
    try { $listener.Start() }
    catch { throw 'Port 30004 is unavailable. Stop the process using it before restarting this script.' }
    finally { $listener.Stop() }

    # 以 `--no-pub` 启动离线友好的 Web 开发服务器，并透传 Flutter 进程退出码。
    Write-Host 'Flutter Web: http://127.0.0.1:30004 (open manually once Flutter is ready).'
    Write-Host 'Saved endpoint settings override these build defaults. Start the selected backend separately.'
    & $flutter.Source run -d web-server --web-hostname 127.0.0.1 --web-port 30004 --no-pub `
        "--dart-define=API_BASE_URL=$($endpoints.API_BASE_URL)" `
        "--dart-define=WS_BASE_URL=$($endpoints.WS_BASE_URL)" `
        "--dart-define=STORAGE_BASE_URL=$($endpoints.STORAGE_BASE_URL)"
    exit $LASTEXITCODE
}
catch {
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
