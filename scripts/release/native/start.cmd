@echo off
rem Windows 原生发布包启动入口脚本。
rem 先切换至发布包目录并校验文件清单与 SHA-256 完整性，校验通过后透传参数给 start-native.mjs 启动服务。
setlocal
rem 进入脚本所在目录，确保相对路径指向发布包内的校验与启动脚本。
pushd "%~dp0" || exit /b 1
rem 启动前执行发布包完整性与平台架构校验，失败时直接跳过启动流程。
node package-native.mjs --verify .
if errorlevel 1 goto finish
rem 校验通过后将全部命令行参数转发给统一原生启动器。
node start-native.mjs %*
:finish
rem 保存退出码并恢复原工作目录；无参双击启动且执行失败时暂停窗口以便查看报错。
set "NEKO_EXIT=%ERRORLEVEL%"
popd
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
