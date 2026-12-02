#!/bin/bash
# 启动 Foogle · 多账号编排系统
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  npm i
fi
echo "控制台: http://127.0.0.1:8787"
node src/server.js
