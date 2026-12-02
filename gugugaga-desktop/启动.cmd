@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Sidecar 指纹浏览器

rem ── 清掉毒化变量：ELECTRON_RUN_AS_NODE=1 会让 electron.exe 退化成纯 node，
rem    表现是 Cannot read properties of undefined (reading 'isPackaged') 或者静默 exit 1
set ELECTRON_RUN_AS_NODE=

rem ── nvm4w 的 node 不在 PATH 里时补一份（服务子进程探测 node 要用）
if exist "C:\nvm4w\nodejs" set "PATH=C:\nvm4w\nodejs;%PATH%"

rem ── 优先本地二进制，省掉 npx 解析与联网
if exist "node_modules\electron\dist\electron.exe" goto local
goto npx

:local
"node_modules\electron\dist\electron.exe" . %*
goto status

:npx
echo [启动] 没有 node_modules\electron\dist\electron.exe，改用 npx electron
call npx electron . %*
goto status

:status
set "RC=%ERRORLEVEL%"
if "%RC%"=="0" goto end
echo.
echo [启动失败] 退出码 %RC%
echo ================= 自查 =================
echo [1] node 版本
node -v
echo [2] electron 版本
"node_modules\electron\dist\electron.exe" --version
echo [3] 8787 端口占用
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 8787 -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,State,OwningProcess | Format-Table -AutoSize"
echo ========================================
pause

:end
exit /b %RC%
