@echo off
rem Windows 一键启动入口脚本：调用同目录下 scripts\startup.mjs 启动应用服务
rem 在退出前暂停控制台并透传原始退出码，防止双击运行时错误信息一闪而过
rem 启用局部环境变量作用域，避免 NEKO_EXIT 污染调用方命令行环境
setlocal
rem 基于脚本所在目录定位并运行 Node 启动协调器
node "%~dp0scripts\startup.mjs" start
rem 立即保存上一条命令的退出码，防止后续命令覆盖状态
set "NEKO_EXIT=%ERRORLEVEL%"
rem 非零退出码表示启动失败，输出失败提示并暂停等待用户查看上方报错
if not "%NEKO_EXIT%"=="0" echo Startup failed. See the error above.
pause
rem 将原始退出码透传给上层调用进程或快捷方式
exit /b %NEKO_EXIT%
