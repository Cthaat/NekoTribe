@echo off
rem 原生后端发布包 Windows 启动入口
rem 切入脚本所在目录，先校验发布包完整性，再透传参数给 start-native.mjs 启动服务
setlocal
pushd "%~dp0" || exit /b 1
rem 启动前执行清单与 SHA-256 校验，失败时直接跳转收尾
node package-native.mjs --verify .
if errorlevel 1 goto finish
rem 完整性校验通过后，将全部命令行参数原样交给原生启动器
node start-native.mjs %*
:finish
rem 恢复调用前目录；若无参双击启动且异常退出，则暂停窗口便于查看报错
set "NEKO_EXIT=%ERRORLEVEL%"
popd
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
