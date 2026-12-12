#!/bin/bash
# 安全重启 Foogle：先 kill 旧进程，**等端口真释放**再启动——
# 旧实例关远程浏览器连接要十几秒，秒起新进程必撞 EADDRINUSE 双死（12-03 实证掉线根因）
cd "$(dirname "$0")"
# node 由 nvm 提供：非交互 SSH/cron 不加载 .bashrc，这里自举（缺 nvm 时静默跳过，原生 PATH 有 node 也兼容）
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
fi
echo "停止旧实例…"
for i in 1 2 3 4 5; do
  PIDS=$(lsof -ti:8787 2>/dev/null)
  [ -z "$PIDS" ] && break
  echo "$PIDS" | xargs kill 2>/dev/null
  sleep 1
done
# 等端口真正释放（旧进程关浏览器最长 ~20s，给 40s 预算）
for i in $(seq 1 40); do
  lsof -ti:8787 >/dev/null 2>&1 || break
  sleep 1
done
if lsof -ti:8787 >/dev/null 2>&1; then
  echo "端口 40 秒未释放，强杀"
  lsof -ti:8787 | xargs kill -9 2>/dev/null
  sleep 2
fi
echo "启动新实例…"
nohup node src/server.js >> /tmp/foogle.log 2>&1 &
sleep 2
CODE=$(curl -s -m 3 http://127.0.0.1:8787/api/health -o /dev/null -w '%{http_code}')
if [ "$CODE" = "200" ]; then
  echo "已重启: http://127.0.0.1:8787 (health=200)"
else
  echo "启动异常 health=$CODE——查 /tmp/foogle.log 尾部"
  exit 1
fi
