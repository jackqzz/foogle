#!/usr/bin/env bash
# 部署到 Windows 上的 AdsPower 主机并远程运行
# 用法: ./scripts/deploy-windows.sh [启动|仅同步]
#   默认：同步代码 + npm install + 远程启动服务
# 前置：Windows 已开 OpenSSH、已装 Node、已配好免密 key（见对话内说明）

set -euo pipefail

HOST="${WIN_HOST:-96440@192.168.1.120}"
DEST="${WIN_DEST:-foogle}"
PORT="${PANEL_PORT:-8787}"

echo "==> [1/4] 同步代码到 ${HOST}:${DEST} (tar over ssh)"
tar czf - \
  --exclude node_modules --exclude .git --exclude venv \
  --exclude 'data/db.json' --exclude 'data/states' --exclude 'data/artifacts' \
  --exclude profiles --exclude 'config/settings.json' \
  . | ssh "$HOST" "if not exist %DEST% mkdir %DEST% && cd %DEST% && tar xzf -"
echo "    同步完成（注意：data/db.json 与 config/settings.json 不覆盖 Windows 侧）"

echo "==> [2/4] Windows 侧 npm install"
ssh "$HOST" "cd %DEST% && npm install --omit=dev 2>nul || npm install --omit=dev"

echo "==> [3/4] 写入 Windows 侧运行配置（ads 模式 + localhost AdsPower）"
ssh "$HOST" "cd %DEST% && node -e \"const fs=require('fs');const p='config/settings.json';fs.mkdirSync('config',{recursive:true});const d=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):{};d.browserMode='ads';d.adspower={baseUrl:'127.0.0.1:50325',apiKey:'83db4c74a7e7502a0f588ee5ba3aef4e00a3eb6de9cd1ba4'};fs.writeFileSync(p,JSON.stringify(d,null,2));console.log('settings ok')\""

echo "==> [4/4] 启动面板（后台，日志在 %DEST%\\\\server.log）"
ssh "$HOST" "cd %DEST% && taskkill /F /IM node.exe /FI \"WINDOWTITLE eq foogle*\" >nul 2>&1 & exit /b 0" || true
# 用 powershell Start-Process 脱离 SSH 会话常驻
ssh "$HOST" "cd %DEST% && powershell -Command \"Start-Process -FilePath 'node' -ArgumentList 'src/server.js' -WorkingDirectory '%CD%' -WindowStyle Hidden -RedirectStandardOutput 'server.log' -RedirectStandardError 'server.err.log'\" && timeout /t 2 >nul"
echo ""
echo "完成。面板在 Windows 侧 http://127.0.0.1:${PORT}"
echo "mac 侧访问方式（二选一）："
echo "  · LAN 直连:  http://${HOST#*@}:${PORT}   （需 Windows 防火墙放行 node，或面板绑定 0.0.0.0）"
echo "  · SSH 隧道:  ssh -N -L ${PORT}:127.0.0.1:${PORT} ${HOST}   然后 http://127.0.0.1:${PORT}"
echo ""
echo "远程查日志:  ssh ${HOST} \"type ${DEST}\\\\server.log\""
