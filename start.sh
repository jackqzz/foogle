#!/bin/bash
# 启动 Foogle · 多账号编排系统
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
fi
if [ ! -d node_modules ]; then
  npm i
fi
echo "控制台: http://127.0.0.1:8787"
node src/server.js
