@echo off
rem 源码目录 Windows 快捷启动脚本。
rem 将全部命令行参数透传给 scripts\start-native.mjs，自动识别当前后端 worktree 并启动服务。
setlocal
rem 经由脚本绝对路径定位启动编排器，避免受调用方当前工作目录影响。
node "%~dp0scripts\start-native.mjs" %*
rem 捕获退出码；以无参双击方式运行且失败时暂停窗口，防止错误信息一闪而过。
set "NEKO_EXIT=%ERRORLEVEL%"
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
