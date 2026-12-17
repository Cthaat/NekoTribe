# NekoTribe Oracle V2 数据库全量重置脚本（Windows PowerShell）。
# 负责删除 `neko_readonly`/`neko_admin`/`neko_app` 用户与 `neko_index`/`neko_data`/`neko_temp` 表空间并清空 DBA 回收站，
# 优先通过运行中的本地 Oracle Docker 容器以 SYSDBA 执行，未检测到容器时回退至宿主机 `sqlplus`（凭据经 stdin 传入且脱敏输出）。
param(
  [switch]$Force,
  [string]$OracleContainerName,
  [string]$OracleSysServiceName,
  [string]$OraclePdbName
)

$ErrorActionPreference = 'Stop'

$RootDir = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $RootDir

# 加载 `.env` 文件中尚未在当前进程设置的环境变量，已有外部环境变量保持更高优先级。
function Import-DotEnv {
  param([string]$Path)

  if (-not (Test-Path $Path)) {
    return
  }

  Get-Content $Path | ForEach-Object {
    $Line = $_.Trim()
    if (
      $Line -and
      -not $Line.StartsWith('#') -and
      $Line -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$'
    ) {
      $Name = $Matches[1]
      $Value = $Matches[2].Trim()
      if (
        ($Value.StartsWith('"') -and $Value.EndsWith('"')) -or
        ($Value.StartsWith("'") -and $Value.EndsWith("'"))
      ) {
        $Value = $Value.Substring(1, $Value.Length - 2)
      }
      if ($null -eq [Environment]::GetEnvironmentVariable($Name, 'Process')) {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
      }
    }
  }
}

# 校验 Oracle 标识符（SID / PDB 名称）仅包含安全字符，防止拼入 `ALTER SESSION` 或连接串引发注入。
function Assert-OracleIdentifier {
  param(
    [string]$Value,
    [string]$Name
  )

  if ($Value -notmatch '^[A-Za-z][A-Za-z0-9_$#]*$') {
    throw "$Name is not a safe Oracle identifier: $Value"
  }
}

# 检查指定名称的 Oracle Docker 容器当前是否处于运行状态；若 Docker 命令执行异常则中止重置。
function Test-DockerContainerRunning {
  param([string]$Name)

  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    return $false
  }

  $Names = docker ps --format '{{.Names}}'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect Docker containers; reset stopped.' }
  return ($Names | Select-String -Pattern "^$([regex]::Escape($Name))$" -Quiet)
}

# 轮询容器内 Oracle 监听状态（最多 60 次、每次间隔 10 秒），确保数据库可接受 SYSDBA 连接。
function Wait-OracleContainer {
  param([string]$Name)

  for ($Index = 1; $Index -le 60; $Index++) {
    docker exec $Name sh -lc 'lsnrctl status >/dev/null 2>&1'
    if ($LASTEXITCODE -eq 0) {
      return
    }
    Write-Host "Waiting for Oracle listener ($Index/60)..."
    Start-Sleep -Seconds 10
  }

  throw 'Oracle listener did not become ready in time.'
}

# 生成目标 PDB 的幂等重置 SQL 脚本：先切入目标 PDB，再按容忍缺失错误码（ORA-01918 / ORA-00959）的策略依次删除用户与表空间。
function New-ResetSql {
  param([string]$PdbName)

  @"
SET SERVEROUTPUT ON
SET DEFINE OFF
WHENEVER SQLERROR EXIT SQL.SQLCODE
WHENEVER OSERROR EXIT FAILURE ROLLBACK

DECLARE
  PROCEDURE try_switch_container IS
  BEGIN
    EXECUTE IMMEDIATE 'ALTER SESSION SET CONTAINER = $PdbName';
    DBMS_OUTPUT.PUT_LINE('[OK] switched container to $PdbName');
  EXCEPTION
    WHEN OTHERS THEN
      RAISE;
  END;
BEGIN
  try_switch_container;
END;
/

DECLARE
  PROCEDURE drop_optional(
    p_sql          IN VARCHAR2,
    p_label        IN VARCHAR2,
    p_missing_code IN NUMBER
  ) IS
  BEGIN
    EXECUTE IMMEDIATE p_sql;
    DBMS_OUTPUT.PUT_LINE('[OK] dropped ' || p_label);
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLCODE = p_missing_code THEN
        DBMS_OUTPUT.PUT_LINE('[SKIP] missing ' || p_label);
      ELSE
        DBMS_OUTPUT.PUT_LINE('[ERROR] failed to drop ' || p_label || ': ' || SQLERRM);
        RAISE;
      END IF;
  END;

  PROCEDURE run_noncritical(
    p_sql   IN VARCHAR2,
    p_label IN VARCHAR2
  ) IS
  BEGIN
    EXECUTE IMMEDIATE p_sql;
    DBMS_OUTPUT.PUT_LINE('[OK] ' || p_label);
  EXCEPTION
    WHEN OTHERS THEN
      DBMS_OUTPUT.PUT_LINE('[WARN] skip ' || p_label || ': ' || SQLERRM);
  END;
BEGIN
  DBMS_OUTPUT.PUT_LINE('Resetting NekoTribe Oracle V2 objects...');

  drop_optional('DROP USER neko_readonly CASCADE', 'user neko_readonly', -1918);
  drop_optional('DROP USER neko_admin CASCADE', 'user neko_admin', -1918);
  drop_optional('DROP USER neko_app CASCADE', 'user neko_app', -1918);

  drop_optional(
    'DROP TABLESPACE neko_index INCLUDING CONTENTS AND DATAFILES',
    'tablespace neko_index',
    -959
  );
  drop_optional(
    'DROP TABLESPACE neko_data INCLUDING CONTENTS AND DATAFILES',
    'tablespace neko_data',
    -959
  );
  drop_optional(
    'DROP TABLESPACE neko_temp INCLUDING CONTENTS AND DATAFILES',
    'tablespace neko_temp',
    -959
  );

  run_noncritical('PURGE DBA_RECYCLEBIN', 'purged DBA recycle bin');

  DBMS_OUTPUT.PUT_LINE('NekoTribe Oracle V2 reset finished.');
END;
/

EXIT;
"@
}

# 在运行中的 Oracle Docker 容器内复制并执行临时重置脚本；检测到 ORA/SP2/TNS 错误码时屏蔽原始输出报错，完成后删除容器内临时文件。
function Invoke-DockerOracleReset {
  param(
    [string]$Name,
    [string]$SqlFile
  )

  $Target = '/tmp/neko_tribe-oracle-v2-reset.sql'
  Wait-OracleContainer -Name $Name
  docker cp $SqlFile "${Name}:$Target"
  if ($LASTEXITCODE -ne 0) {
    throw 'Failed to copy reset SQL into Oracle container.'
  }

  $SqlOutput = docker exec -i -e "ORACLE_SID=$OracleSysServiceName" $Name sqlplus -L -s '/ as sysdba' "@$Target"
  if ($LASTEXITCODE -ne 0) {
    throw "Oracle reset failed with exit code $LASTEXITCODE."
  }
  if (($SqlOutput -join "`n") -match '(ORA-|SP2-|TNS-)\d{4,5}') { throw 'Oracle reset failed; SQL output suppressed.' }

  docker exec $Name rm -f $Target | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to remove temporary reset SQL.' }
}

# 宿主机直连重置分支：校验主机/端口/口令格式后，通过标准输入向 `sqlplus /nolog` 注入 SYSDBA 登录与执行命令。
function Invoke-LocalSqlplusReset {
  param([string]$SqlFile)

  if (-not (Get-Command sqlplus -ErrorAction SilentlyContinue)) {
    throw "sqlplus is not available and Oracle container '$OracleContainerName' is not running."
  }

  if (-not $env:ORACLE_HOST) { throw 'ORACLE_HOST is required' }
  if (-not $env:ORACLE_PORT) { throw 'ORACLE_PORT is required' }
  if (-not $env:ORACLE_PWD) { throw 'ORACLE_PWD is required for SYSDBA reset' }

  if ($env:ORACLE_PWD -match '["\r\n]' -or $env:ORACLE_HOST -notmatch '^[A-Za-z0-9_.:-]+$' -or $env:ORACLE_PORT -notmatch '^\d+$') {
    throw 'Unsupported Oracle connection value; reset stopped.'
  }
  # Credentials travel through stdin, never argv. Suppress SQLPlus output that could echo CONNECT.
  $LoginSql = "WHENEVER OSERROR EXIT FAILURE ROLLBACK`nWHENEVER SQLERROR EXIT FAILURE ROLLBACK`nSET ECHO OFF VERIFY OFF DEFINE OFF`nCONNECT sys/`"$($env:ORACLE_PWD)`"@//$($env:ORACLE_HOST):$($env:ORACLE_PORT)/$OracleSysServiceName AS SYSDBA`n@`"$SqlFile`"`nEXIT;"
  $SqlOutput = $LoginSql | sqlplus -L -s /nolog 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Oracle reset failed with exit code $LASTEXITCODE."
  }
  if (($SqlOutput -join "`n") -match '(ORA-|SP2-|TNS-)\d{4,5}') { throw 'Oracle reset failed; SQL output suppressed.' }
}

# 读取本地 `.env` 并回填容器名、CDB 服务名及 PDB 名称的默认值，随后执行标识符安全校验。
Import-DotEnv -Path '.env'

if (-not $OracleContainerName) {
  $OracleContainerName = if ($env:ORACLE_CONTAINER_NAME) { $env:ORACLE_CONTAINER_NAME } else { 'oracle19c' }
}
if (-not $OracleSysServiceName) {
  $OracleSysServiceName = if ($env:ORACLE_SYS_SERVICE_NAME) { $env:ORACLE_SYS_SERVICE_NAME } else { 'ORCLCDB' }
}
if (-not $OraclePdbName) {
  $OraclePdbName = if ($env:ORACLE_PDB_NAME) { $env:ORACLE_PDB_NAME } else { 'ORCLPDB1' }
}

Assert-OracleIdentifier -Value $OracleSysServiceName -Name 'OracleSysServiceName'
Assert-OracleIdentifier -Value $OraclePdbName -Name 'OraclePdbName'

Write-Warning 'This will DROP NekoTribe V2 users and tablespaces: neko_app, neko_admin, neko_readonly, neko_data, neko_index, neko_temp.'
Write-Warning 'All V2 schema objects, seed data, materialized views, grants, and stored code created by data/neko_tribe-oracle-v2.sql will be removed.'

# 非 `-Force` 模式下强制要求操作者显式输入 `RESET`，防止误删全库对象。
if (-not $Force) {
  $Answer = Read-Host 'Type RESET to continue'
  if ($Answer -ne 'RESET') {
    Write-Host 'Reset cancelled.'
    exit 1
  }
}

# 将生成的重置 SQL 写入临时文件，优先走 Docker 容器通路，否则回退到本地 `sqlplus`，最终无条件清理本地临时文件。
$TempSql = Join-Path $env:TEMP "neko_tribe-oracle-v2-reset-$PID.sql"
New-ResetSql -PdbName $OraclePdbName | Set-Content -Path $TempSql -Encoding UTF8

try {
  if (Test-DockerContainerRunning -Name $OracleContainerName) {
    Invoke-DockerOracleReset -Name $OracleContainerName -SqlFile $TempSql
  }
  else {
    Invoke-LocalSqlplusReset -SqlFile $TempSql
  }
}
finally {
  Remove-Item -LiteralPath $TempSql -Force -ErrorAction SilentlyContinue
}

Write-Host 'Database reset finished. You can now run scripts/init-db.ps1 again.'
