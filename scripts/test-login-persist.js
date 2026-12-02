#!/usr/bin/env node
/**
 * 登录态持久化回归测试（对应三个真实 bug）。
 *
 * 背景（data/db.json 实测证据链）：
 *   23:31:23 login  ok=True  "人工接管后登录成功"
 *   23:31:41 chain  ok=False page.goto: Target page, context or browser has been closed
 *   23:39:41 verify ok=False 未登录
 *   23:53:31 login  ok=False page.goto: Target page, context or browser has been closed
 * 且 data/states/ 一直是空的 —— 从未写出 storageState。
 *
 * 三个 bug：
 *   Bug 1  三处「人工接管后登录成功」裸 return，绕过 saveStorageState
 *   Bug 2  stopSidecar 直接 proc.kill()（Windows = TerminateProcess），Chrome 来不及把
 *          cookie 刷进 user-data-dir/Cookies
 *   Bug 3  /myaccount\.google\.com/.test(page.url()) 对整串 URL 做正则，
 *          accounts.google.com/restart?continue=https%3A%2F%2Fmyaccount.google.com%2F 会误命中
 *          → 假成功 → 甚至会把未登录的 context 存成 state
 *
 * 用法：
 *   node scripts/test-login-persist.js          纯静态 + stub 行为测试（默认，不联网、不起浏览器）
 *   node scripts/test-login-persist.js --live   追加真机持久化验证（起 Edge，写 __test cookie，
 *                                               优雅关闭，重开同一 profile 断言 cookie 还在）
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOGIN = path.join(ROOT, 'src', 'google', 'login.js');
const BROWSER = path.join(ROOT, 'src', 'browser.js');
const SIDECAR = path.join(ROOT, 'src', 'sidecar.js');
const DB = path.join(ROOT, 'data', 'db.json');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}${extra ? `  — ${extra}` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL  ${name}${extra ? `  — ${extra}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => fs.readFileSync(p, 'utf8');

/** 去掉注释行（块注释的 * 行、// 行），避免注释里提到的旧写法被当成代码命中。 */
function stripCommentLines(src) {
  return src
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');
}

/**
 * 从源码里按名字抠出一个 function 声明。
 *
 * 必须先跳过参数列表再找函数体大括号 —— 否则 `stopSidecar(proc, { graceful = true })` 里
 * 解构参数的那个 `{` 会被当成函数体开头，抠出来的只有签名，SIGTERM/SIGKILL 全查不到。
 */
function extractFunction(src, name) {
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(src);
  if (!m) return null;
  const start = src.lastIndexOf('\n', m.index) + 1;

  // 跳过参数列表（按圆括号配平，解构里的花括号不参与）
  let i = src.indexOf('(', m.index);
  let pd = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') pd++;
    else if (src[i] === ')') {
      pd--;
      if (pd === 0) {
        i++;
        break;
      }
    }
  }

  // 参数后第一个 { 才是函数体，按大括号配平（模板串里的 ${} 是配平的，不影响深度）
  let j = src.indexOf('{', i);
  let depth = 0;
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') {
      depth--;
      if (depth === 0) {
        j++;
        break;
      }
    }
  }
  return src.slice(start, j);
}

/** 统计真实调用点（排除定义行、import 行、注释行）。 */
function countCalls(src, name) {
  const lines = src.split(/\r?\n/);
  let n = 0;
  lines.forEach((line) => {
    const t = line.trim();
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    if (t.startsWith('import ')) return;
    if (new RegExp(`function\\s+${name}\\b`).test(t)) return;
    // 认 name( 这种调用，且不是 "function name("
    const re = new RegExp(`(^|[^.\\w])${name}\\s*\\(`, 'g');
    if (re.test(t)) n++;
  });
  return n;
}

/* ------------------------------------------------------------------ *
 * 0) 基线：db.json 快照（结束时必须一模一样）
 * ------------------------------------------------------------------ */
function dbSnapshot() {
  if (!fs.existsSync(DB)) return null;
  const buf = fs.readFileSync(DB);
  return {
    size: buf.length,
    mtimeMs: fs.statSync(DB).mtimeMs,
    sha256: createHash('sha256').update(buf).digest('hex')
  };
}
const dbBefore = dbSnapshot();
console.log(`\n[0] 基线  data/db.json = ${dbBefore ? `${dbBefore.size} bytes sha256=${dbBefore.sha256.slice(0, 16)}…` : '(不存在)'}\n`);

const loginSrc = read(LOGIN);
const browserSrc = read(BROWSER);
const sidecarSrc = read(SIDECAR);

/* ------------------------------------------------------------------ *
 * Bug 1 静态断言
 * ------------------------------------------------------------------ */
console.log('[Bug 1] 人工接管成功路径必须收尾落盘');

const SUCCESS_MARK = '人工接管后登录成功';
const slices = loginSrc.split(/\r?\n/);
const markLines = [];
slices.forEach((line, i) => {
  if (line.includes(SUCCESS_MARK) && !line.trim().startsWith('*') && !line.trim().startsWith('//')) {
    markLines.push(i);
  }
});

ok('存在 3 处「人工接管后登录成功」出口', markLines.length === 3, `实际 ${markLines.length} 处 (行 ${markLines.map((i) => i + 1).join(', ')})`);

let allFinalized = true;
const bareSites = [];
for (const i of markLines) {
  const lo = Math.max(0, i - 8);
  const hi = Math.min(slices.length - 1, i + 8);
  const window = slices.slice(lo, hi + 1).join('\n');
  if (!/finalizeSuccess|saveStorageState/.test(window)) {
    allFinalized = false;
    bareSites.push(i + 1);
  }
}
ok('三处出口附近都有 finalizeSuccess/saveStorageState（无裸 return）', allFinalized, bareSites.length ? `裸 return 行: ${bareSites.join(', ')}` : '3/3');

ok('login.js 定义了 finalizeSuccess', /function\s+finalizeSuccess\s*\(/.test(loginSrc));

const finalizeCalls = countCalls(loginSrc, 'finalizeSuccess');
ok('finalizeSuccess 被 ≥3 处调用', finalizeCalls >= 3, `实际 ${finalizeCalls} 处`);

const saveCallsInLogin = countCalls(loginSrc, 'saveStorageState');
ok('saveStorageState 在 login.js 内有真实调用（收尾实现点）', saveCallsInLogin >= 1, `实际 ${saveCallsInLogin} 处`);

// 旧 bug 特征：login.js 底部内联的那份收尾（dismissPrompts + probeLogin + saveStorageState 同段）
// 现在只允许存在于 finalizeSuccess 里，不允许再有一份 inline 副本
// 容器可传第三个参数 {name}；检查调用次数及收尾位置，不把参数个数当成调用次数。
ok('saveStorageState 只有一份实现调用（不再有内联副本）', saveCallsInLogin === 1, `实际 ${saveCallsInLogin} 份`);

const finalizeDefBlock = extractFunction(loginSrc, 'doFinalizeSuccess') || extractFunction(loginSrc, 'finalizeSuccess') || '';
ok('finalizeSuccess 内部等待 saveStorageState(account, context, …)', /\bawait\s+saveStorageState\s*\(\s*account\s*,\s*context\s*[,)]/.test(finalizeDefBlock));
ok(
  'finalizeSuccess 内部依次含 dismissPrompts + probeLogin 校验',
  /dismissPrompts\s*\(/.test(finalizeDefBlock) && /probeLogin\s*\(/.test(finalizeDefBlock)
);

// 「落盘可达的成功出口」总数：finalizeSuccess 调用点即成功出口
ok(
  '落盘可达的成功出口 ≥ 3（原全项目只有 2 个 saveStorageState 调用点）',
  finalizeCalls + saveCallsInLogin >= 3,
  `finalizeSuccess×${finalizeCalls} + saveStorageState×${saveCallsInLogin}`
);

/* ------------------------------------------------------------------ *
 * Bug 3 静态断言
 * ------------------------------------------------------------------ */
console.log('\n[Bug 3] 不再对整串 URL 做 myaccount 正则');

// 旧写法：/myaccount\.google\.com/.test(page.url())
// 只在「代码行」里查，注释里提到这段旧写法是说明文档，不算回归
const oldPattern = /\/myaccount\\?\.google\\?\.com\/\s*\.test\(\s*page\.url\(\)\s*\)/;
ok('旧的 /myaccount…/.test(page.url()) 写法已消失', !oldPattern.test(stripCommentLines(loginSrc)));

ok('login.js 导出 isRealMyAccountUrl', /export function isRealMyAccountUrl\s*\(/.test(loginSrc));
ok('isRealMyAccountUrl 解析 hostname 而非整串匹配', /new URL\(/.test(loginSrc) && /hostname/.test(loginSrc));

ok('存在 confirmLoggedIn 严格复核函数', /function\s+confirmLoggedIn\s*\(/.test(loginSrc));
ok('confirmLoggedIn 使用 navigate: false 的轻量探活', /probeLogin\([^)]*navigate:\s*false/.test(loginSrc));
ok(
  '成功分支要求 confirmLoggedIn 通过才收尾',
  /urlLooksLoggedIn\s*&&\s*\(?\s*await\s+confirmLoggedIn\(/.test(loginSrc)
);

ok(
  'waitForHumanChallenge 签名含 context 参数',
  /async function waitForHumanChallenge\([^)]*context/.test(loginSrc)
);
ok('没有 context 时明确不判定成功', /if \(!context\) return false;/.test(loginSrc));

/* ------------------------------------------------------------------ *
 * Bug 3 行为断言（把函数源码抠出来单跑，不 import 整个模块）
 * ------------------------------------------------------------------ */
console.log('\n[Bug 3] isRealMyAccountUrl 行为（eval 真实函数体）');

let isReal = null;
try {
  const fnSrc = extractFunction(loginSrc, 'isRealMyAccountUrl');
  // 去掉 export 前缀后 eval
  const clean = fnSrc.replace(/^export\s+/, '');
  isReal = new Function(`${clean}\nreturn isRealMyAccountUrl;`)();
} catch (e) {
  isReal = null;
  console.log(`    (提取失败: ${e.message})`);
}

const FAKE_RESTART =
  'https://accounts.google.com/restart?continue=https%3A%2F%2Fmyaccount.google.com%2F&dsh=abc123&flowName=WebLiteSignIn';
const FAKE_DECODED = 'https://accounts.google.com/restart?continue=https://myaccount.google.com/&hl=zh-CN';

ok('已提取 isRealMyAccountUrl', typeof isReal === 'function');
if (typeof isReal === 'function') {
  ok('假 URL restart?continue=…（编码）不判为 myaccount', isReal(FAKE_RESTART) === false);
  ok('假 URL restart?continue=…（明文）不判为 myaccount', isReal(FAKE_DECODED) === false);
  ok('accounts.google.com/challenge 不判为 myaccount', isReal('https://accounts.google.com/challenge/totp') === false);
  ok('真 myaccount 首页判为 myaccount', isReal('https://myaccount.google.com/') === true);
  ok('真 myaccount 子路径判为 myaccount', isReal('https://myaccount.google.com/security') === true);
  ok('evil 域里的 myaccount 串不判为 myaccount', isReal('https://evil.example/myaccount.google.com') === false);
  ok('非法 URL 不抛错且返回 false', isReal('not-a-url') === false && isReal('') === false);
} else {
  for (let i = 0; i < 7; i++) ok(`isRealMyAccountUrl 行为断言 #${i + 1}`, false, '函数提取失败');
}

/* ------------------------------------------------------------------ *
 * Bug 2 静态断言
 * ------------------------------------------------------------------ */
console.log('\n[Bug 2] stopSidecar 优雅关闭');

const stopBlock = extractFunction(sidecarSrc, 'stopSidecar') || '';
ok('stopSidecar 是 async 函数', /export async function stopSidecar/.test(sidecarSrc));
ok('stopSidecar 签名含 graceful 与 timeoutMs', /\{\s*graceful\s*=\s*true\s*,\s*timeoutMs\s*=\s*8000\s*\}/.test(stopBlock), 'graceful=true, timeoutMs=8000');
ok('实现里有 SIGTERM 分支', /SIGTERM/.test(stopBlock));
ok('实现里有 SIGKILL 兜底', /SIGKILL/.test(stopBlock));
ok('实现里等待 exit 事件（once/on exit）', /once\('exit'/.test(sidecarSrc) && /waitForExit/.test(stopBlock));
ok('返回布尔（是否优雅退出）', /return true;/.test(stopBlock) && /return false;/.test(stopBlock));

// 旧 bug 特征： try { proc.kill(); } catch {}
const oldKill = /try\s*\{\s*proc\.kill\(\s*\)\s*;\s*\}\s*catch/;
ok('不存在「裸 proc.kill() 后立刻返回」的旧写法', !oldKill.test(sidecarSrc));
ok('stopSidecar 里没有无参 proc.kill()', !/proc\.kill\(\s*\)/.test(stopBlock));

/* ------------------------------------------------------------------ *
 * Bug 2 行为断言（stub 子进程）
 * ------------------------------------------------------------------ */
console.log('\n[Bug 2] stopSidecar 行为（stub 子进程）');

function makeProc({ pid = 4242, autoExitMs = null, exitOnKill = null } = {}) {
  const listeners = new Map();
  const p = {
    pid,
    exitCode: null,
    signalCode: null,
    kills: [],
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return p;
    },
    once(ev, fn) {
      const wrap = (...a) => {
        p.removeListener(ev, wrap);
        fn(...a);
      };
      return p.on(ev, wrap);
    },
    removeListener(ev, fn) {
      const l = listeners.get(ev) || [];
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
      return p;
    },
    emit(ev, ...a) {
      for (const fn of [...(listeners.get(ev) || [])]) fn(...a);
    },
    kill(sig) {
      p.kills.push(sig || 'SIGTERM');
      if (sig === undefined || sig === exitOnKill || exitOnKill === null) {
        if (exitOnKill !== null && sig === exitOnKill) p.exit();
      }
      return true;
    },
    exit(code = 0) {
      if (p.exitCode !== null) return;
      p.exitCode = code;
      p.emit('exit', code);
    }
  };
  if (autoExitMs != null) setTimeout(() => p.exit(), autoExitMs);
  return p;
}

let stopSidecar = null;
try {
  const srcs = ['waitForExit', 'taskkillGraceful', 'stopSidecar']
    .map((n) => extractFunction(sidecarSrc, n))
    .filter(Boolean)
    .join('\n\n')
    .replace(/\bexport\s+/g, ''); // new Function 里不能有 ESM 语法
  const factory = new Function(
    'logger',
    'spawn',
    'process',
    `${srcs}\nreturn stopSidecar;`
  );
  const stubLogger = { dim() {}, warn() {}, info() {} };
  const stubSpawn = () => {
    const handlers = new Map();
    const tk = {
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
        return tk;
      },
      _fire(ev, v) {
        for (const fn of handlers.get(ev) || []) fn(v);
      }
    };
    setTimeout(() => tk._fire('exit', 0), 5);
    return tk;
  };
  stopSidecar = factory(stubLogger, stubSpawn, process);
} catch (e) {
  console.log(`    (extract 失败: ${e.message})`);
}

ok('已提取可执行的 stopSidecar', typeof stopSidecar === 'function');

if (typeof stopSidecar === 'function') {
  // A) 自然退出：不该动 kill
  {
    const proc = makeProc({ autoExitMs: 40 });
    const graceful = await stopSidecar(proc, { graceful: true, timeoutMs: 500 });
    ok('自然退出 → 返回 true 且未调用 kill', graceful === true && proc.kills.length === 0, `kills=[${proc.kills.join(',')}]`);
  }

  // B) graceful=false → 立刻 SIGKILL
  {
    const proc = makeProc({ exitOnKill: 'SIGKILL' });
    const graceful = await stopSidecar(proc, { graceful: false, timeoutMs: 300 });
    ok('graceful=false → 立刻 SIGKILL 且返回 false', proc.kills.includes('SIGKILL') && graceful === false, `kills=[${proc.kills.join(',')}]`);
  }

  // C) 超时 → 先优雅请求，等不到才 SIGKILL
  {
    const proc = makeProc({ exitOnKill: 'SIGKILL' });
    const t0 = Date.now();
    const graceful = await stopSidecar(proc, { graceful: true, timeoutMs: 250 });
    const ms = Date.now() - t0;
    const sigkillIdx = proc.kills.indexOf('SIGKILL');
    ok(
      '超时 → SIGKILL 收尾且返回 false（优雅请求在前）',
      graceful === false && sigkillIdx >= 0,
      `${ms}ms kills=[${proc.kills.join(',')}]`
    );
  }

  // D) SIGTERM 路径能等到 exit 并返回 true（非 win32 分支 / 无 pid 的进程）
  {
    const proc = makeProc({ pid: null, exitOnKill: 'SIGTERM' });
    const graceful = await stopSidecar(proc, { graceful: true, timeoutMs: 1800 });
    ok('SIGTERM 后等到 exit → 返回 true', graceful === true, `kills=[${proc.kills.join(',')}]`);
  }

  // E) 空进程
  {
    const graceful = await stopSidecar(null, { graceful: true });
    ok('stopSidecar(null) 返回 true（幂等）', graceful === true);
  }
} else {
  for (let i = 0; i < 5; i++) ok(`stopSidecar 行为断言 #${i + 1}`, false, '函数提取失败');
}

/* ------------------------------------------------------------------ *
 * Bug 2 关闭顺序（browser.js）
 * ------------------------------------------------------------------ */
console.log('\n[Bug 2] browser.js 关闭顺序');

const closeIdx = browserSrc.indexOf('const close = async () => {');
const closeBlock = closeIdx >= 0 ? browserSrc.slice(closeIdx, browserSrc.indexOf('\n  };', closeIdx) + 5) : '';

ok('找到 browser.js 的 close 实现', closeIdx >= 0);
ok('close 里有 cdpBrowser.close()（attach 断连分支）', /cdpBrowser\.close\(\)/.test(closeBlock));
ok(
  'close 里发 CDP Browser.close（newBrowserCDPSession）',
  /newBrowserCDPSession\(\)/.test(closeBlock) && /send\('Browser\.close'\)/.test(closeBlock)
);
ok('close 里 await stopSidecar(..., { graceful: true, timeoutMs })', /await stopSidecar\([^,]+,\s*\{\s*graceful:\s*true,\s*timeoutMs:/.test(closeBlock));

const iSettle = closeBlock.indexOf('sleep(CLOSE_SETTLE_MS)');
const iBrowserClose = closeBlock.indexOf("send('Browser.close')");
const iContextClose = closeBlock.indexOf('await context.close()');
const iStop = closeBlock.indexOf('stopSidecar(');
ok(
  '顺序：静置 → Browser.close → (兜底) context.close → stopSidecar',
  iSettle >= 0 && iBrowserClose > iSettle && iBrowserClose < iContextClose && iStop > iContextClose,
  `settle@${iSettle} browserClose@${iBrowserClose} ctxClose@${iContextClose} stop@${iStop}`
);
ok(
  'context.close() 不在 Browser.close 之前（否则会拆掉 CDP 会话）',
  iContextClose > iBrowserClose
);
ok('存在「已优雅关闭（等待 Xms）」日志', /已优雅关闭（等待 \$\{waited\}ms）/.test(browserSrc));
ok('存在「强制关闭（超时）」日志', /强制关闭（超时/.test(browserSrc));
ok('CLOSE_SETTLE_MS = 500', /const CLOSE_SETTLE_MS = 500;/.test(browserSrc));

/* ------------------------------------------------------------------ *
 * 真机持久化（--live）
 * ------------------------------------------------------------------ */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitCdp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const up = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => resolve(false));
    });
    if (up) return `http://127.0.0.1:${port}`;
    await sleep(200);
  }
  throw new Error(`CDP ${port} 未就绪`);
}

async function livePersistence() {
  console.log('\n[Live] 真机持久化验证：写 cookie → 优雅关闭 → 重开同一 profile');

  const { loadPlaywright } = await import('../src/pw.js');
  const { chromium } = await loadPlaywright();
  const { stopSidecar, edgeExe } = await import('../src/sidecar.js');
  const exe = edgeExe();
  if (!fs.existsSync(exe || '')) throw new Error(`找不到 msedge.exe: ${exe}`);

  const profile = path.join(os.tmpdir(), `ggg-persist-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  console.log(`  profile: ${profile}`);

  const launch = async (port) => {
    const child = spawn(
      exe,
      [
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${port}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--window-size=900,700',
        'about:blank'
      ],
      { stdio: 'ignore', windowsHide: false, detached: false }
    );
    const endpoint = await waitCdp(port);
    const cdp = await chromium.connectOverCDP(endpoint);
    const context = cdp.contexts()[0] || (await cdp.newContext());
    return { child, cdp, context };
  };

  // 重开后**不导航**直接读：一旦先访问 google.com，新下发的 cookie 会污染观测
  const dump = async (context) => {
    const all = await context.cookies().catch(() => []);
    return all
      .filter((c) => String(c.name).startsWith('__test'))
      .map((c) => `${c.name}=${c.value}(domain=${c.domain}, ${c.expires === -1 ? 'session' : `expires=${c.expires}`})`);
  };

  // ---- 第一次 ----
  const p1 = await freePort();
  const r1 = await launch(p1);
  console.log(`  起 Edge #1 port=${p1} pid=${r1.child.pid}`);
  const page = r1.context.pages()[0] || (await r1.context.newPage());
  await page.goto('https://www.google.com', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => {
    console.log(`  (goto 失败，不影响 cookie 实验: ${e.message.split('\n')[0]})`);
  });

  const expires = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
  await r1.context.addCookies([
    // 带 expires 的持久 cookie —— 模拟「登录成功后要保住的那一类」
    { name: '__test', value: 'keep-me', domain: '.google.com', path: '/', expires },
    // 对照组：不带 expires 的 session cookie（浏览器按规范启动时会丢弃，本脚本只观测不断言）
    { name: '__test_session', value: 'session-only', domain: '.google.com', path: '/' }
  ]);
  const before = await dump(r1.context);
  console.log(`  关闭前 cookie: ${before.length ? before.join(' | ') : '(空)'}`);

  // ---- 按 browser.js 的顺序优雅关闭：静置 → CDP Browser.close → 等 exit ----
  const t0 = Date.now();
  await sleep(500);
  let browserCloseOk = false;
  try {
    const sess = await r1.cdp.newBrowserCDPSession();
    await sess.send('Browser.close');
    browserCloseOk = true;
  } catch (e) {
    console.log(`  Browser.close 失败: ${e.message.split('\n')[0]}`);
  }
  // 等它自己退出（模拟 stopSidecar 的自然退出窗口）
  let selfExited = false;
  for (let i = 0; i < 50; i++) {
    if (r1.child.exitCode !== null) {
      selfExited = true;
      break;
    }
    await sleep(100);
  }
  const exitedMs = Date.now() - t0;
  const graceful = await stopSidecar(r1.child, { graceful: true, timeoutMs: 8000 });
  const waited = Date.now() - t0;
  console.log(`  关闭结果: ${graceful ? '已优雅关闭' : '强制关闭（超时）'}（等待 ${waited}ms，自行退出=${selfExited} @${exitedMs}ms）`);

  // 直接查 Cookies 库（证据：真的写进 profile 了）
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dbFile = path.join(profile, 'Default', 'Network', 'Cookies');
    if (fs.existsSync(dbFile)) {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const rows = db
        .prepare("SELECT name, CAST(is_persistent AS TEXT) p FROM cookies WHERE name LIKE '__test%'")
        .all();
      console.log(`  Cookies 库 (${fs.statSync(dbFile).size} bytes): ${rows.length ? rows.map((r) => `${r.name}(persistent=${r.p})`).join(' | ') : '(无 __test 行)'}`);
      db.close();
    } else {
      console.log('  Cookies 库不存在');
    }
  } catch (e) {
    console.log(`  (查库跳过: ${e.message})`);
  }

  // ---- 第二次：同一 profile，先不导航 ----
  const p2 = await freePort();
  const r2 = await launch(p2);
  console.log(`  起 Edge #2 port=${p2} pid=${r2.child.pid}`);
  const after = await dump(r2.context);
  console.log(`  重开后 cookie（未导航）: ${after.length ? after.join(' | ') : '(空)'}`);

  await stopSidecar(r2.child, { graceful: true, timeoutMs: 8000 });

  console.log('\n[Live] 断言');
  ok('CDP Browser.close 发送成功', browserCloseOk === true);
  ok('浏览器自行退出（不需要 taskkill）', selfExited === true, `${exitedMs}ms`);
  ok('stopSidecar 返回 true（优雅关闭）', graceful === true, `${waited}ms`);
  ok('关闭前写入 __test', before.some((s) => s.startsWith('__test=')));
  ok('重开后 __test 仍在（持久 cookie 保住了）', after.some((s) => s.startsWith('__test=')));
  ok('两次 __test 值一致', (() => {
    const b = before.find((s) => s.startsWith('__test='));
    const a = after.find((s) => s.startsWith('__test='));
    return Boolean(b && a && b.split('(')[0] === a.split('(')[0]);
  })());

  // 清理
  await sleep(300);
  let cleaned = false;
  for (let i = 0; i < 12 && !cleaned; i++) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      cleaned = true;
    } catch {
      await sleep(400);
    }
  }
  console.log(`  测试 profile 清理: ${cleaned ? '已删除' : '删除失败（可能是进程未完全退出）'}`);
  ok('测试 profile 已删除', cleaned === true, profile);
}

/* ------------------------------------------------------------------ *
 * 收尾：db.json 不许被写
 * ------------------------------------------------------------------ */
const live = process.argv.includes('--live');
if (live) {
  try {
    await livePersistence();
  } catch (e) {
    fail++;
    failures.push('live persistence');
    console.log(`  FAIL  live persistence — ${e.message}`);
  }
}

const dbAfter = dbSnapshot();
console.log('\n[回归] data/db.json 未被写');
ok(
  'data/db.json 未被写（size + mtime + sha256 全一致）',
  Boolean(dbBefore && dbAfter) &&
    dbBefore.size === dbAfter.size &&
    dbBefore.mtimeMs === dbAfter.mtimeMs &&
    dbBefore.sha256 === dbAfter.sha256,
  `${dbBefore ? dbBefore.size : '(-)'} → ${dbAfter ? dbAfter.size : '(-)'} bytes, sha256 ${dbBefore ? dbBefore.sha256.slice(0, 12) : '-'}`
);

console.log(`\n${'='.repeat(60)}`);
console.log(`结果: ${pass}/${pass + fail} PASS${fail ? `  (${fail} FAIL)` : ''}`);
if (fail) {
  console.log(`失败项:\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log('全部通过');

