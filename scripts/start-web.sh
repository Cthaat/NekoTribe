#!/usr/bin/env bash
# Linux / macOS 开发环境启动 Flutter Web 本地开发服务器（127.0.0.1:30004）的 Bash 脚本。
# 与 `scripts/start-web.ps1` 保持相同契约：校验环境依赖 -> 合并 `app_config.json` 与环境变量端点 ->
# 校验 URL 合法性及 30004 回环端口空闲 -> 通过 `--dart-define` 注入默认端点启动 `flutter run`。
set -euo pipefail
# 切换到项目根目录，并检查 Flutter SDK、pub 依赖清单及用于配置/端口预检的 python3。
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
command -v flutter >/dev/null 2>&1 || fail 'Flutter SDK missing. Install Flutter and add its bin directory to PATH.'
[[ -f .dart_tool/package_config.json ]] || fail 'Dependencies missing. Run flutter pub get in this project first (network access may be needed).'
command -v python3 >/dev/null 2>&1 || fail 'Python 3 is required for endpoint and port checks. Install python3 first.'

# 读取与客户端一致的默认配置并叠加环境变量覆盖；若覆盖了 API_BASE_URL，则默认清空 WS/Storage 以便自动派生。
# Read the same defaults as the app, then apply optional environment overrides.
mapfile -t endpoints < <(python3 - <<'PY'
import json
import os
with open('assets/config/app_config.json', encoding='utf-8') as config_file:
    defaults = json.load(config_file)['defaults']
derive_origin = bool(os.environ.get('API_BASE_URL'))
for name, key in [('API_BASE_URL', 'apiBaseUrl'), ('WS_BASE_URL', 'wsBaseUrl'), ('STORAGE_BASE_URL', 'storageBaseUrl')]:
    default = '' if derive_origin and name != 'API_BASE_URL' else defaults.get(key, '')
    print(os.environ.get(name) or default)
PY
)
[[ ${#endpoints[@]} -eq 3 ]] || fail 'Cannot read endpoint configuration.'
# 使用 Python 严格校验三组端点 URL（协议、主机、非 0 端口、无凭据/空白/query/fragment），并试绑 127.0.0.1:30004 确认端口可用。
python3 - "${endpoints[@]}" <<'PY'
import socket
import sys
import re
from urllib.parse import urlsplit
for name, value in zip(('API_BASE_URL', 'WS_BASE_URL', 'STORAGE_BASE_URL'), sys.argv[1:]):
    if name != 'API_BASE_URL' and not value:
        continue
    try:
        uri = urlsplit(value)
        schemes = ('ws', 'wss') if name == 'WS_BASE_URL' else ('http', 'https')
        valid = (re.match(r'^[a-z]+://[^/]+', value, re.IGNORECASE)
                 and uri.scheme in schemes and uri.hostname and uri.port != 0
                 and '@' not in uri.netloc and not re.search(r'[\\\s?#]', value))
    except ValueError:
        valid = False
    if not valid:
        sys.exit(f'ERROR: {name} must be an absolute base URL without credentials, query, or fragment.')
try:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 30004))
except OSError:
    sys.exit('ERROR: Port 30004 is unavailable. Stop the process using it before restarting this script.')
PY

# 以 `--no-pub` 启动本地 Web 开发服务器，使用 exec 替换当前 Shell 进程以便信号与退出码直通。
printf '%s\n' 'Flutter Web: http://127.0.0.1:30004 (open manually once Flutter is ready).' \
    'Saved endpoint settings override these build defaults. Start the selected backend separately.'
exec flutter run -d web-server --web-hostname 127.0.0.1 --web-port 30004 --no-pub \
    "--dart-define=API_BASE_URL=${endpoints[0]}" \
    "--dart-define=WS_BASE_URL=${endpoints[1]}" \
    "--dart-define=STORAGE_BASE_URL=${endpoints[2]}"
