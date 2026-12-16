@echo off
rem 仓库根目录面向 Windows 用户的 Flutter Web 本地开发服务器启动入口。
rem 委托执行 scripts\start-web.ps1 并在退出前暂停窗口，便于双击启动时保留启动日志与错误提示。
setlocal
rem 临时为当前 PowerShell 进程绕过执行策略并禁用用户配置，减少本机策略差异导致的启动失败。
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-web.ps1"
set "NEKO_EXIT=%ERRORLEVEL%"
pause
exit /b %NEKO_EXIT%
