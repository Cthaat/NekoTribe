@echo off
rem Nuxt 生产发布包 Windows 启动入口
rem 切入包根目录，先校验完整性并准备平台依赖联接点，再启动 Nuxt 服务端
setlocal
pushd "%~dp0" || exit /b 1
rem 校验 nuxt-package.json 摘要并补建 node_modules 目录联接点
node scripts\package-nuxt.mjs --prepare .
if errorlevel 1 goto finish
rem 依赖就绪后委托 run-nuxt.mjs 以生产模式启动并透传参数
node scripts\run-nuxt.mjs start %*
:finish
rem 恢复原目录；若无参双击运行失败则暂停，避免控制台一闪而过
set "NEKO_EXIT=%ERRORLEVEL%"
popd
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
