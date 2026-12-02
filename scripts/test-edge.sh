#!/usr/bin/env bash
# test-edge.sh —— Edge（第 5 种 browserMode）的自检。
#
#   bash scripts/test-edge.sh          # 只跑静态断言（默认，不启浏览器）
#   bash scripts/test-edge.sh --live   # 静态断言 + 实机冒烟（真起 msedge.exe，连 CDP 读 UA/brands）
#
# 静态断言：grep 源码，确认 4 处改动都在位，且 Chrome 侧的关键参数没被删。
# 实机冒烟：--headless=new + 独立临时 profile（$TMPDIR 下），CDP 读 navigator.userAgent 与
#          navigator.userAgentData.brands，断言 UA 里真的含 Edg/；结束关进程、删 profile。
#          Edge 起不来或 CDP 连不上 → 打印原因并 exit 1，不 hang（每一步都有硬超时）。
#
# 为什么实机段要先导航一次：navigator.userAgentData 只在安全上下文暴露（about:blank 的
# 不透明 origin 不算），不导航去 localhost 就只能读到 null，误判成「Edge 没有 brands」。
#
# Windows 上用 git bash 跑：Git\bin\bash.exe scripts/test-edge.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || { echo "FAIL  进不去项目目录: $ROOT"; exit 1; }

PASS=0
FAIL=0
TOTAL=0

pass() { PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); printf 'FAIL  %s\n' "$1"; }

# check_fixed <说明> <文件> <固定字符串>
check_fixed() {
  local name="$1" file="$2" needle="$3"
  if [ ! -f "$file" ]; then fail "$name（缺文件 $file）"; return; fi
  if grep -qF -- "$needle" "$file"; then pass "$name"; else fail "$name（$file 里找不到: $needle）"; fi
}

# check_regex <说明> <文件> <ERE>
check_regex() {
  local name="$1" file="$2" re="$3"
  if [ ! -f "$file" ]; then fail "$name（缺文件 $file）"; return; fi
  if grep -qE -- "$re" "$file"; then pass "$name"; else fail "$name（$file 里没有匹配: $re）"; fi
}

echo "=== Edge 支持 · 静态断言（$ROOT） ==="
echo

# ---------- 改动 1：src/sidecar.js 的浏览器路径 ----------
check_fixed  "sidecar.js 有 msedge.exe 路径"                  src/sidecar.js 'msedge.exe'
check_regex  "sidecar.js 导出 edgeExe()"                      src/sidecar.js 'export function edgeExe'
check_regex  "sidecar.js 导出 browserExe(kind)"               src/sidecar.js 'export function browserExe'
check_fixed  "sidecar.js 有按浏览器分组的 BROWSER_PATHS"      src/sidecar.js 'const BROWSER_PATHS = {'
check_regex  "sidecar.js chromeExe() 仍在（向后兼容）"        src/sidecar.js 'export function chromeExe'
check_fixed  "sidecar.js startSidecar 接受 opts.browser"      src/sidecar.js "normalizeKind(opts.browser"
check_fixed  "sidecar.js 加了 --no-edge-shopping-assistant"   src/sidecar.js '--no-edge-shopping-assistant'
# 另一会话刚加的两个禁扩展开关：不能被这次改动删掉
check_fixed  "sidecar.js 保留 --disable-extensions"           src/sidecar.js '--disable-extensions'
check_fixed  "sidecar.js 保留 --disable-component-extensions-with-background-pages" \
             src/sidecar.js '--disable-component-extensions-with-background-pages'

# ---------- 改动 2：src/browser.js 的 mode 与 channel ----------
check_fixed  "browser.js 有 Playwright 的 Edge channel 'msedge'" src/browser.js "'msedge'"
check_regex  "browser.js 有 edge 分支（mode === 'edge'）"        src/browser.js "mode === 'edge'"
check_fixed  "browser.js 把 kind 记成 mode（edge 即 edge）"      src/browser.js "kind = mode;"
check_regex  "browser.js sidecar 分支收 edge"                   src/browser.js "mode === 'sidecar' \\|\\| mode === 'edge'"
check_regex  "browser.js 接管路径的 kind 判断含 edge"           src/browser.js "kind === 'edge'"
check_fixed  "browser.js 给 startSidecar 传 browser"            src/browser.js "browser: mode === 'edge' ? 'edge' : 'chrome'"
check_fixed  "browser.js CAMO_ARGS 也带 Edge 开关"              src/browser.js '--no-edge-shopping-assistant'

# ---------- 改动 3：src/fingerprint.js 的版本与 UA/brands ----------
check_fixed  "fingerprint.js 有 Edg/ UA 段"                     src/fingerprint.js 'Edg/'
check_fixed  "fingerprint.js 有 Microsoft Edge brand"           src/fingerprint.js 'Microsoft Edge'
check_regex  "fingerprint.js 导出 detectEdgeVersion()"          src/fingerprint.js 'export function detectEdgeVersion'
check_regex  "fingerprint.js 有 browserKindOf()"                src/fingerprint.js 'export function browserKindOf'
check_fixed  "fingerprint.js 返回对象带 browser 字段"           src/fingerprint.js '    browser,'
check_fixed  "fingerprint.js 读 msedge 版本目录"                src/fingerprint.js 'Microsoft\\Edge\\Application'

# ---------- 改动 4：src/config.js 的 browserMode 枚举 ----------
check_regex  "config.js browserMode 注释含 edge"                src/config.js "browserMode: 'sidecar', *//.*edge"
check_regex  "config.js browserMode 默认值仍是 'sidecar'"       src/config.js "browserMode: 'sidecar',"

# ---------- stealth.js：brands 是否注入（只查证，不改） ----------
check_fixed  "stealth.js 从 FP.brands 注入 userAgentData"       src/stealth.js 'FP.brands'

echo
echo "-----"
printf '静态断言通过 %d/%d\n' "$PASS" "$TOTAL"

if [ "$FAIL" -ne 0 ]; then
  echo "有 $FAIL 项 FAIL"
  exit 1
fi

# ============================================================ 实机冒烟
if [ "${1:-}" != "--live" ]; then
  echo "未指定 --live，跳过实机冒烟（bash scripts/test-edge.sh --live 才起 Edge）"
  exit 0
fi

echo
echo "=== 实机冒烟：真实 msedge.exe + CDP ==="

EDGE_BIN=""
for c in \
  "/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  "/c/Program Files/Microsoft/Edge/Application/msedge.exe"
do
  if [ -f "$c" ]; then EDGE_BIN="$c"; break; fi
done
if [ -z "$EDGE_BIN" ] && [ -n "${LOCALAPPDATA:-}" ]; then
  c="$LOCALAPPDATA/Microsoft/Edge/Application/msedge.exe"
  if [ -f "$c" ]; then EDGE_BIN="$c"; fi
fi
if [ -z "$EDGE_BIN" ]; then
  echo "LIVE FAIL  找不到 msedge.exe（试过 Program Files (x86) / Program Files / %LOCALAPPDATA%）"
  exit 1
fi
echo "Edge 可执行文件: $EDGE_BIN"

# 临时 profile：独立目录，绝不碰用户真实 profile
PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/gugugaga-edge-XXXXXX" 2>/dev/null || mktemp -d)"
if [ -z "${PROFILE:-}" ] || [ ! -d "$PROFILE" ]; then
  echo "LIVE FAIL  建不出临时 profile 目录"
  exit 1
fi
echo "临时 profile: $PROFILE"

EDGE_PID=""
cleanup() {
  if [ -n "${EDGE_PID:-}" ]; then
    kill "$EDGE_PID" 2>/dev/null
    if command -v taskkill >/dev/null 2>&1; then
      MSYS_NO_PATHCONV=1 taskkill /PID "$EDGE_PID" /T /F >/dev/null 2>&1
    fi
    wait "$EDGE_PID" 2>/dev/null
  fi
  # Windows 上文件句柄释放有延迟：重试若干次再宣告清理完成
  local i=0
  while [ -d "$PROFILE" ] && [ "$i" -lt 20 ]; do
    rm -rf "$PROFILE" 2>/dev/null
    [ -d "$PROFILE" ] && sleep 0.3
    i=$((i + 1))
  done
  if [ -d "$PROFILE" ]; then
    echo "注意  临时 profile 没删干净（可能仍被进程占用）: $PROFILE"
  else
    echo "清理完成：Edge 进程已结束，临时 profile 已删除"
  fi
}
trap cleanup EXIT

# 端口：优先 9510，被占就往后挪；选不到就失败退出，不 hang
PORT=""
for p in 9510 9511 9512 9513 9514 9515; do
  if EDGE_PORT="$p" node -e 'const net=require("net");const s=net.createServer();s.once("error",()=>process.exit(1));s.once("listening",()=>s.close(()=>process.exit(0)));s.listen(Number(process.env.EDGE_PORT),"127.0.0.1");' >/dev/null 2>&1; then
    PORT="$p"
    break
  fi
done
if [ -z "$PORT" ]; then
  echo "LIVE FAIL  9510-9515 全被占用，找不到可用调试端口"
  exit 1
fi
echo "调试端口: $PORT"

"$EDGE_BIN" \
  --headless=new \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  --disable-extensions \
  --disable-component-extensions-with-background-pages \
  --no-edge-shopping-assistant \
  about:blank >/dev/null 2>&1 &
EDGE_PID=$!
echo "Edge PID: $EDGE_PID"

# CDP 读取：UA / brands / 高熵值；连不上 30s 内失败退出
EDGE_PORT="$PORT" node --input-type=module -e '
const base = "http://127.0.0.1:" + process.env.EDGE_PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let version = null;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(base + "/json/version");
    if (r.ok) { version = await r.json(); break; }
  } catch (e) {}
  await sleep(500);
}
if (!version) {
  console.error("LIVE FAIL  30s 内连不上 CDP " + base + "（Edge 没起来或调试端口没监听）");
  process.exit(1);
}

let tabs = [];
for (let i = 0; i < 20; i++) {
  try {
    const r = await fetch(base + "/json/list");
    if (r.ok) {
      tabs = await r.json();
      if (tabs.some((t) => t.type === "page")) break;
    }
  } catch (e) {}
  await sleep(300);
}
const tab = tabs.find((t) => t.type === "page");
if (!tab || !tab.webSocketDebuggerUrl) {
  console.error("LIVE FAIL  CDP 上没有可用的 page target");
  process.exit(1);
}
if (typeof WebSocket !== "function") {
  console.error("LIVE FAIL  本机 Node 没有内置 WebSocket（需要 Node >= 22），无法直连 CDP");
  process.exit(1);
}

/* --- 极简 CDP 客户端：id 配对 + 每条命令硬超时 --- */
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("CDP WebSocket 10s 未 open")), 10000);
  ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
  ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket 连接失败")); });
});

let seq = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  let msg = null;
  try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
  if (!msg.id || !pending.has(msg.id)) return;
  const slot = pending.get(msg.id);
  pending.delete(msg.id);
  clearTimeout(slot.timer);
  if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
  else slot.resolve(msg.result);
});

function send(method, params, timeoutMs) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + " 超时 " + (timeoutMs || 15000) + "ms"));
    }, timeoutMs || 15000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}

async function evalInPage(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, 15000);
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails.exception;
    throw new Error((d && d.description) || "页面脚本抛异常");
  }
  return r && r.result ? r.result.value : undefined;
}

/* userAgentData 只在安全上下文存在：about:blank 读不到，导航到 127.0.0.1 的调试端点
   （localhost 属于 potentially trustworthy）再读。 */
let uad = false;
try {
  await send("Page.enable", {}, 10000);
  await send("Page.navigate", { url: base + "/json/version" }, 10000);
  for (let i = 0; i < 40; i++) {
    try {
      uad = Boolean(await evalInPage("typeof navigator.userAgentData !== \"undefined\" && navigator.userAgentData !== null"));
      if (uad) break;
    } catch (e) {}
    await sleep(250);
  }
} catch (e) {
  console.error("LIVE FAIL  导航到安全上下文失败: " + e.message);
  process.exit(1);
}
if (!uad) {
  console.error("LIVE FAIL  导航后仍拿不到 navigator.userAgentData（无法核对 brands）");
  process.exit(1);
}

const expr = `(async () => {
  const d = navigator.userAgentData;
  const hev = await d.getHighEntropyValues(["uaFullVersion", "fullVersionList", "platformVersion", "architecture"]);
  return JSON.stringify({
    href: location.href,
    ua: navigator.userAgent,
    appVersion: navigator.appVersion,
    vendor: navigator.vendor,
    platform: d.platform,
    brands: d.brands.map((b) => b.brand + "/" + b.version),
    uaFullVersion: hev.uaFullVersion,
    fullVersionList: hev.fullVersionList.map((b) => b.brand + "/" + b.version),
    platformVersion: hev.platformVersion,
    architecture: hev.architecture
  });
})()`;

let raw = null;
try {
  raw = await evalInPage(expr);
} catch (e) {
  console.error("LIVE FAIL  读取 UA/brands 失败: " + e.message);
  process.exit(1);
} finally {
  try { ws.close(); } catch (e) {}
}

let info = null;
try { info = JSON.parse(String(raw)); } catch (e) {
  console.error("LIVE FAIL  读回的 JS 结果不是 JSON: " + String(raw).slice(0, 200));
  process.exit(1);
}

console.log("CDP Browser : " + String(version.Browser || ""));
console.log("UA          : " + info.ua);
console.log("appVersion  : " + info.appVersion);
console.log("vendor      : " + info.vendor);
console.log("uaPlatform  : " + info.platform);
console.log("brands      : " + JSON.stringify(info.brands));
console.log("uaFullVer   : " + info.uaFullVersion);
console.log("fullVerList : " + JSON.stringify(info.fullVersionList));
console.log("platformVer : " + info.platformVersion + " / " + info.architecture);

const problems = [];
if (!/Edg\//.test(String(info.ua))) problems.push("UA 里没有 Edg/（不是真 Edge）");
const brandsOk = Array.isArray(info.brands) && info.brands.some((b) => b.indexOf("Microsoft Edge/") === 0);
if (!brandsOk) problems.push("userAgentData.brands 里没有 Microsoft Edge");
if (String(info.vendor) !== "Google Inc.") problems.push("navigator.vendor 不是 Google Inc.（Edge 实际值）");
const orderOk = Array.isArray(info.brands) && info.brands.length === 3 && info.brands[0].indexOf("Chromium/") === 0 && info.brands[1].indexOf("Not.A/Brand/") === 0 && info.brands[2].indexOf("Microsoft Edge/") === 0;
if (!orderOk) problems.push("brands 顺序不是 [Chromium, Not.A/Brand, Microsoft Edge]: " + JSON.stringify(info.brands));
if (problems.length) {
  console.error("LIVE FAIL  " + problems.join("；"));
  process.exit(1);
}
const m = /Edg\/([0-9]+)\.([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(String(version.Browser || ""));
console.log(
  "LIVE OK  UA 含 Edg/，brands 顺序与原生一致（Chromium → Not.A/Brand → Microsoft Edge）" +
    (m ? "；CDP 报 Edge " + m[1] + "." + m[2] + "." + m[3] + "." + m[4] : "")
);
'
RC=$?

echo
if [ "$RC" -ne 0 ]; then
  echo "实机冒烟 FAIL（node 退出码 $RC）"
  exit 1
fi
echo "实机冒烟 PASS"
exit 0
