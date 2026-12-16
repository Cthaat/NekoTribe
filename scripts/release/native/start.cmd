@echo off
rem 原生发布包 Windows 启动器，由 package-native.mjs 打包至发布目录根目录。
rem 先切换至发布目录并校验文件清单与 SHA-256 哈希，通过后再透传参数调用 start-native.mjs 启动后端。
setlocal
rem 切入脚本所在发布目录，确保相对路径指向当前发布包而非外部工作目录。
pushd "%~dp0" || exit /b 1
rem 启动前强制执行发布包完整性与目标平台校验，失败时跳过启动流程直接收尾。
node package-native.mjs --verify .
if errorlevel 1 goto finish
rem 校验通过后将全部命令行参数原样交给 start-native.mjs 启动原生后端。
node start-native.mjs %*
:finish
rem 暂存退出码并恢复原工作目录；若失败且未传参（如双击运行），暂停保留终端错误信息后再退出。
set "NEKO_EXIT=%ERRORLEVEL%"
popd
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
