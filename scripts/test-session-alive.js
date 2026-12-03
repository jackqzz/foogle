#!/usr/bin/env node
/**
 * 会话判活自检（纯静态 + stub 行为，不连浏览器、不碰 data/db.json）
 *
 * 背景：浏览器退出后（日志 `sidecar edge 退出 code=0`）session 仍留在 liveSessions 里，
 * 后续「启动」全部静默复用死实例 —— 表现为 state=done 但没有窗口。
 * 这个脚本锁两件事：
 *   A) isSessionAlive 的判定表（真跑 src/browser.js 里那份源码，不复制逻辑）；
 *   B) runner.js / browser.js 里那些「复用前必须判活」的结构还在（防止有人回退）。
 *
 * 为什么用「从源码里抠函数体再 new Function」而不是 `import '../src/browser.js'`：
 *   browser.js 会牵进 store.js/config.js，import 期间可能初始化 data 目录与数据库。
 *   验收要求 data/db.json 字节数不变，自检脚本自己不能是污染源。
 *   抠出来的仍是**构建时真实的那份实现**，行为断言照旧有效。
 */

'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BROWSER_JS = path.join(ROOT, 'src', 'browser.js');
const RUNNER_JS = path.join(ROOT, 'src', 'runner.js');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond) {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`FAIL  ${name}`);
  }
}

/** 从源码里按大括号配对抠出一段以 `{` 开始的代码块（跳过字符串与注释里的括号） */
function sliceBlock(src, braceAt) {
  let depth = 0;
  let inStr = null;
  let inLine = false;
  let inBlock = false;
  for (let p = braceAt; p < src.length; p++) {
    const c = src[p];
    const n = src[p + 1];
    if (inLine) {
      if (c === '\n') inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') {
        inBlock = false;
        p++;
      }
      continue;
    }
    if (inStr) {
      if (c === '\\') {
        p++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') {
      inLine = true;
      p++;
      continue;
    }
    if (c === '/' && n === '*') {
      inBlock = true;
      p++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      inStr = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return { text: src.slice(braceAt, p + 1), end: p };
    }
  }
  return null;
}

/** 抠出 `function name(...) {...}` 声明，或类方法 `async name(...) {...}` */
function extractFunction(src, name) {
  const decl = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
  if (decl) {
    const braceAt = src.indexOf('{', decl.index + decl[0].length - 1);
    if (braceAt < 0) return null;
    const blk = sliceBlock(src, braceAt);
    return blk ? src.slice(decl.index, blk.end + 1) : null;
  }
  // 类方法（runner.js 的 ensureSession / doLaunch 就在 class 里）
  const method = new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?${name}\\s*\\([^)]*\\)\\s*\\{`).exec(src);
  if (!method) return null;
  const braceAt = src.indexOf('{', method.index + method[0].length - 1);
  if (braceAt < 0) return null;
  const blk = sliceBlock(src, braceAt);
  return blk ? src.slice(method.index, blk.end + 1) : null;
}

/** 把源码里的函数体变成可调用函数（去掉 export / 注释不影响语义） */
function compileFunction(fnText) {
  const body = fnText.replace(/^export\s+/, '');
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn ${/function\s+(\w+)/.exec(body)[1]};`)();
}

/* ------------------------------------------------------------------ *
 * A. isSessionAlive 判定表（跑真实源码）
 * ------------------------------------------------------------------ */

const browserSrc = fs.readFileSync(BROWSER_JS, 'utf8');
const aliveFnText = extractFunction(browserSrc, 'isSessionAlive');
check('browser.js 导出 isSessionAlive(session)', Boolean(aliveFnText) && /export\s+function\s+isSessionAlive\s*\(/.test(browserSrc));

const isSessionAlive = aliveFnText ? compileFunction(aliveFnText) : () => false;

/** 一个"活着"的 session 骨架：page 未关、连接在、子进程未退出 */
function liveSession(overrides = {}) {
  const s = {
    page: { isClosed: () => false, bringToFront: async () => {} },
    context: { browser: () => ({ isConnected: () => true }) },
    child: { exitCode: null },
    ...overrides
  };
  return s;
}

// 1) 全活 → true
check('活实例：page 未关 + child 未退出 + isConnected=true → true', isSessionAlive(liveSession()) === true);

// 2) page.isClosed() === true → false（浏览器退出后 Playwright/CdpPage 的真实状态）
check('page.isClosed()=true → false', isSessionAlive(liveSession({ page: { isClosed: () => true } })) === false);

// 3) child.exitCode === 0（已退出）→ false
check('child.exitCode=0（进程已退出）→ false', isSessionAlive(liveSession({ child: { exitCode: 0 } })) === false);

// 3b) child.exitCode 非 0（崩溃退出）→ false
check('child.exitCode=1（异常退出）→ false', isSessionAlive(liveSession({ child: { exitCode: 1 } })) === false);

// 4) browser().isConnected() === false → false
check(
  'context.browser().isConnected()=false → false',
  isSessionAlive(liveSession({ context: { browser: () => ({ isConnected: () => false }) } })) === false
);

// 5) page.isClosed() 抛错 → false，且不向外冒
let threw = false;
let r5 = null;
try {
  r5 = isSessionAlive(
    liveSession({
      page: {
        isClosed: () => {
          throw new Error('Target page, context or browser has been closed');
        }
      }
    })
  );
} catch {
  threw = true;
}
check('page.isClosed() 抛错 → false（异常不外冒）', threw === false && r5 === false);

// 5b) context.browser() 抛错 → false
let threw2 = false;
let r5b = null;
try {
  r5b = isSessionAlive(
    liveSession({
      context: {
        browser: () => {
          throw new Error('browser has been closed');
        }
      }
    })
  );
} catch {
  threw2 = true;
}
check('context.browser() 抛错 → false（异常不外冒）', threw2 === false && r5b === false);

// 6-8) null / undefined / {} → false
check('session=null → false', isSessionAlive(null) === false);
check('session=undefined → false', isSessionAlive(undefined) === false);
check('session={} → false', isSessionAlive({}) === false);

// 9) 只有 page 没有 context → false
check('缺 context → false', isSessionAlive({ page: { isClosed: () => false } }) === false);

// 10) 只有 context 没有 page → false
check('缺 page → false', isSessionAlive({ context: { browser: () => ({ isConnected: () => true }) } }) === false);

// 11) page 没有 isClosed 能力 → false（不敢当活的使用）
check('page 无 isClosed 方法 → false', isSessionAlive({ page: {}, context: {} }) === false);

// 12) 无 child 字段（persistent context 模式）但其它都活 → true
check('无 child 字段 + page/连接都活 → true', isSessionAlive(liveSession({ child: undefined })) === true);

// 13) child.exitCode=null 显式 → true
check('child.exitCode=null（仍在跑）→ true', isSessionAlive(liveSession({ child: { exitCode: null } })) === true);

// 14) context 没有 browser()（attach 老形状）→ 不因此判死
check('context 无 browser() → 仍按页判活（true）', isSessionAlive(liveSession({ context: {} })) === true);

// 多标签容器保活：原主 tab 关了但仍有其他存活 tab → 切主 tab 并判活，不误杀容器窗
{
  const tab2 = { isClosed: () => false };
  const sMulti = liveSession({
    page: { isClosed: () => true },
    context: { browser: () => ({ isConnected: () => true }), pages: () => [{ isClosed: () => true }, tab2] }
  });
  check('多标签容器：主 tab 关闭但其他 tab 存活 → true 且切换 session.page', isSessionAlive(sMulti) === true && sMulti.page === tab2);

  const sAllClosed = liveSession({
    page: { isClosed: () => true },
    context: { browser: () => ({ isConnected: () => true }), pages: () => [{ isClosed: () => true }] }
  });
  check('多标签容器：全部 tab 已关闭 → false', isSessionAlive(sAllClosed) === false);
}

/* ------------------------------------------------------------------ *
 * B. 结构断言：复用死对象这条路必须堵住
 * ------------------------------------------------------------------ */

const runnerSrc = fs.readFileSync(RUNNER_JS, 'utf8');
const ensureFn = extractFunction(runnerSrc, 'ensureSession');
const launchFn = extractFunction(runnerSrc, 'doLaunch');
const focusFn = extractFunction(browserSrc, 'focusSession');
const closeFn = extractFunction(browserSrc, 'closeSession');

check('runner.js 有 ensureSession', Boolean(ensureFn));
check('runner.js 有 doLaunch', Boolean(launchFn));

// B1) ensureSession 里有 isSessionAlive 调用
check('ensureSession 调用 isSessionAlive', Boolean(ensureFn) && /isSessionAlive\s*\(/.test(ensureFn));

// B2) 判活在「复用返回」之前（顺序错了等于没修）
if (ensureFn) {
  const iAlive = ensureFn.indexOf('isSessionAlive');
  const iReuse = ensureFn.indexOf('return { session: existing, opened: false }');
  check(
    'ensureSession 中 isSessionAlive 出现在 return { session: existing, opened: false } 之前',
    iAlive >= 0 && iReuse > iAlive
  );

  // B3) 失效分支里有 closeSession（清掉死 session）
  const deadBranch = iAlive >= 0 ? ensureFn.slice(iAlive) : '';
  check('ensureSession 失效分支里有 closeSession', /closeSession\s*\(/.test(deadBranch));

  // B4) 清理失败也要兜底删表项，否则死对象仍留在 liveSessions 里
  check('ensureSession 失效分支里有 liveSessions.delete 兜底', /liveSessions\.delete\s*\(/.test(deadBranch));

  // B5) 清理有 try/catch：closeSession 在死对象上抛错不能挡住重开
  check('ensureSession 清理包在 try/catch 里', /try\s*\{[\s\S]*?closeSession[\s\S]*?\}\s*catch/.test(deadBranch));
}

// B6) doLaunch 复用成功时要聚焦
check('doLaunch 有 !opened 分支', Boolean(launchFn) && /if\s*\(\s*!opened\s*\)/.test(launchFn));
if (launchFn) {
  const iNotOpened = launchFn.indexOf('!opened');
  const iFocus = launchFn.indexOf('focusSession');
  check('doLaunch 的 !opened 分支里调用 focusSession', iNotOpened >= 0 && iFocus > iNotOpened);
  check('doLaunch 复用时提示「已置前」', /已置前/.test(launchFn));
}

// B7) focusSession 也要判活
check('focusSession 调用 isSessionAlive', Boolean(focusFn) && /isSessionAlive\s*\(/.test(focusFn));

// B8) closeSession 无论如何都要摘表项（死对象不能留在 liveSessions 里）
check('closeSession 在 finally 里 liveSessions.delete', Boolean(closeFn) && /finally\s*\{[\s\S]*liveSessions\.delete\s*\(/.test(closeFn));

// B9) session 对象挂上 child，isSessionAlive 的进程判定才有真实数据源
check('openProfile 把 sidecar child 挂到 session 上', /child:\s*sidecar\?\.child/.test(browserSrc));

// B10) runner.js 引入的 isSessionAlive / focusSession 来自 browser.js
const importLine = (runnerSrc.match(/import\s*\{[^}]*\}\s*from\s*'\.\/browser\.js'/) || [''])[0];
check('runner.js 从 browser.js 引入 isSessionAlive', /isSessionAlive/.test(importLine));
check('runner.js 从 browser.js 引入 focusSession', /focusSession/.test(importLine));

/* ------------------------------------------------------------------ */

console.log('');
console.log(`结果: ${pass}/${pass + fail} PASS` + (fail ? `（${fail} 条失败）` : ''));
if (fail) {
  console.log('失败项:');
  for (const f of failures) console.log(`  - ${f}`);
}
process.exit(fail ? 1 : 0);
