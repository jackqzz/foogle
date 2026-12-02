#!/usr/bin/env node
/**
 * test-cdp-layer.js —— CDP 直连兼容层（src/cdp/）的静态契约 + 真机冒烟。
 *
 * 用法：
 *   node scripts/test-cdp-layer.js            # 只跑静态断言（不联网、不起浏览器、不写 data/）
 *   node scripts/test-cdp-layer.js --live     # 追加一次真实 Edge 冒烟
 *
 * 静态部分守的是「这层到底有没有做到我们宣称的事」：
 *   - 四个文件在、语法通过
 *   - 源码里不出现旧驱动层的名字（这一层是替换它，不是包它）
 *   - 也不出现 Runtime.enable / Runtime.addBinding（这是全部理由所在）
 *   - 接口清单齐全（业务代码依赖这些方法名）
 *
 * 真机部分（--live）只证明两件事：
 *   1) 裸 CDP 能读到真实 UA、能导航、能读 document.title
 *   2) 整个过程发出的方法清单里**没有** Runtime.enable / Runtime.addBinding
 *      —— 清单会原样打印出来，这是「无痕迹」的唯一证据。
 *
 * 刻意不 import src/config.js：它顶层会 bootstrapSettings()/ensureRuntimeDirs()，
 * 自检不该有写盘副作用（data/db.json 尤其不能被碰）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = process.argv.includes('--live');

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}${detail ? `  ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ''}`);
  }
  return Boolean(cond);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==================================================================== *
 * 静态断言
 * ==================================================================== */

const CDP_FILES = [
  'src/cdp/connection.js',
  'src/cdp/page.js',
  'src/cdp/context.js',
  'src/cdp/index.js'
];

function staticChecks() {
  section('A. 文件与语法');

  const missing = CDP_FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  ok(missing.length === 0, 'A1 src/cdp 四个文件都存在', missing.length ? `缺 ${missing.join(',')}` : `0 缺失`);

  const checkResults = CDP_FILES.map((f) => {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000
    });
    return { f, code: r.status, err: (r.stderr || '').split('\n')[0] };
  });
  const badSyntax = checkResults.filter((r) => r.code !== 0);
  ok(
    badSyntax.length === 0,
    'A2 四个文件 node --check 全 exit 0',
    badSyntax.length ? badSyntax.map((b) => `${b.f}:${b.code} ${b.err}`).join(' | ') : `4/4 exit 0`
  );

  section('B. 没有旧驱动层的痕迹');

  const srcDir = path.join(ROOT, 'src/cdp');
  let pwHits = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.js$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8');
        pwHits += (src.match(/playwright/gi) || []).length;
      }
    }
  };
  if (fs.existsSync(srcDir)) walk(srcDir);
  ok(pwHits === 0, 'B1 src/cdp 里没有旧驱动层的字样', `hits=${pwHits}`);

  const allSrc = CDP_FILES.map(read).filter(Boolean).join('\n');
  ok(!/Runtime\.enable/.test(allSrc), 'B2 源码里不出现 Runtime.enable', '这是本层存在的全部理由');
  ok(!/Runtime\.addBinding/.test(allSrc), 'B3 源码里不出现 Runtime.addBinding');
  ok(/Runtime\.evaluate/.test(allSrc), 'B4 读页面只走 Runtime.evaluate（命令，不需要 enable domain）');

  const connSrc = read('src/cdp/connection.js') || '';
  ok(!/from\s+['"]ws['"]/.test(allSrc) && !/require\(\s*['"]ws['"]/.test(allSrc), 'B5 没有引入 npm 的 ws 依赖');
  ok(/globalThis\.WebSocket/.test(connSrc), 'B6 优先用 Node 内置的全局 WebSocket');
  ok(/undici/.test(connSrc), 'B7 退路是 undici 的 WebSocket（不新增依赖）');
  ok(/methodLog/.test(connSrc) && /methodSummary/.test(connSrc), 'B8 保留了发出的方法日志（验收证据）');

  section('C. 接口清单');

  const ctxSrc = read('src/cdp/context.js') || '';
  const ctxApis = [
    'cookies(',
    'addCookies(',
    'storageState(',
    'pages(',
    'newPage(',
    'addInitScript(',
    'on(',
    'close(',
    'setDefaultTimeout(',
    'isConnected(',
    'browser(',
    'newCDPSession('
  ];
  const ctxMiss = ctxApis.filter((m) => !ctxSrc.includes(m));
  ok(ctxMiss.length === 0, 'C1 CdpContext 接口齐全', ctxMiss.length ? `缺 ${ctxMiss.join(',')}` : `${ctxApis.length}/${ctxApis.length}`);

  const pageSrc = read('src/cdp/page.js') || '';
  const pageApis = [
    'async goto(',
    'url()',
    'async evaluate(',
    'locator(',
    'waitForURL(',
    'screenshot(',
    'setDefaultTimeout(',
    'on(event',
    'keyboard',
    'mouse',
    'isClosed(',
    'async close(',
    'context()'
  ];
  const pageMiss = pageApis.filter((m) => !pageSrc.includes(m));
  ok(pageMiss.length === 0, 'C2 CdpPage 接口齐全', pageMiss.length ? `缺 ${pageMiss.join(',')}` : `${pageApis.length}/${pageApis.length}`);

  const locApis = ['waitFor(', 'async click(', 'async fill(', 'inputValue(', 'isVisible(', 'count(', 'first(', 'nth('];
  const locMiss = locApis.filter((m) => !pageSrc.includes(m));
  ok(locMiss.length === 0, 'C3 CdpLocator 接口齐全', locMiss.length ? `缺 ${locMiss.join(',')}` : `${locApis.length}/${locApis.length}`);

  ok(
    /CdpLocator/.test(pageSrc) && /_expr\(/.test(pageSrc) && /__pwQueryInAll/.test(pageSrc),
    'C4 选择器翻译器在（querySelectorAll + JS 过滤）'
  );
  ok(/:has-text\(/.test(pageSrc) && /:visible/.test(pageSrc) && /:not\(/.test(pageSrc), 'C5 支持 :has-text / :visible / :not 三种扩展');

  section('D. 接入点');

  const browserSrc = read('src/browser.js') || '';
  ok(/config\.cdp\?\.enabled/.test(browserSrc), 'D1 browser.js 里有 config.cdp?.enabled 分支');
  ok(/CdpBrowser\.connect\(/.test(browserSrc), 'D2 browser.js 走 CdpBrowser.connect(sidecar.endpoint)');
  ok(/kind\.endsWith\('-cdp'\)/.test(browserSrc), 'D3 takeover 认 -cdp 后缀（否则会关掉唯一页把浏览器带走）');

  const cfgSrc = read('src/config.js') || '';
  ok(/cdp:\s*\{\s*enabled:\s*false/.test(cfgSrc), 'D4 config.js 有 cdp: { enabled: false（默认关，保留原路径）');
  ok(/cdp:\s*\{\s*enabled:\s*false[^}]*timeoutMs:\s*45000/.test(cfgSrc), 'D5 cdp.timeoutMs 默认 45000');

  const indexSrc = read('src/cdp/index.js') || '';
  ok(/export class CdpBrowser/.test(indexSrc) && /static async connect/.test(indexSrc), 'D6 index.js 导出 CdpBrowser.connect');

  section('E. 业务层没被碰');

  const googleFiles = fs
    .readdirSync(path.join(ROOT, 'src/google'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => `src/google/${f}`);
  const googleTouched = googleFiles.filter((f) => {
    const s = read(f) || '';
    return /src\/cdp|CdpBrowser|CdpPage/.test(s);
  });
  ok(googleTouched.length === 0, 'E1 src/google/** 完全不认识 CDP 层（同一套 page/locator 接口）', `${googleFiles.length} 个文件`);
}

/* ==================================================================== *
 * 真机冒烟（--live）
 * ==================================================================== */

function edgeExe() {
  const cands = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    /* 已经没了 */
  }
}

function rmrf(dir) {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      // Windows 上 profile 目录里的文件可能还被句柄占着，稍等再试
      const end = Date.now() + 400;
      while (Date.now() < end) {
        /* busy wait，避免引入异步 */
      }
    }
  }
  return false;
}

async function waitCdpEndpoint(port, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
      last = 'no webSocketDebuggerUrl';
    } catch (e) {
      last = e.message;
    }
    await sleep(300);
  }
  throw new Error(`CDP 端点 ${timeoutMs}ms 内没起来（${last}）`);
}

/** attach 之后立刻 evaluate 会撞上「上下文还没建好」，这里退避重试 */
async function evalRetry(conn, sessionId, expression, tries = 50) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await conn.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
        { timeoutMs: 8000 }
      );
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'exception');
      return r.result ? r.result.value : undefined;
    } catch (e) {
      last = e;
      await sleep(120);
    }
  }
  throw last || new Error('evaluate 重试耗尽');
}

async function waitReady(conn, sessionId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const rs = await evalRetry(conn, sessionId, 'document.readyState', 1);
      if (rs === 'complete') return true;
    } catch {
      /* 导航中 */
    }
    await sleep(150);
  }
  return false;
}

function printMethods(title, summary) {
  console.log(`\n  --- ${title}：实际发出的 CDP 方法清单 ---`);
  for (const m of summary) console.log(`      ${m.method}   ×${m.count}`);
  const banned = summary.filter((m) => m.method === 'Runtime.enable' || m.method === 'Runtime.addBinding');
  if (banned.length) {
    console.log(`      >>> 危险：出现 ${banned.map((b) => b.method).join(', ')}`);
  } else {
    console.log('      >>> 没有 Runtime.enable / Runtime.addBinding');
  }
  return banned;
}

async function liveChecks() {
  section('F. 真机冒烟（Edge + CDP 直连）');

  const exe = edgeExe();
  if (!ok(Boolean(exe), 'F0 找到 msedge.exe', exe || '未找到')) return;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-layer-'));
  const profile = path.join(tmpRoot, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const shotPath = path.join(tmpRoot, 'shot.png');
  const statePath = path.join(tmpRoot, 'state.json');
  const htmlPath = path.join(tmpRoot, 'form.html');
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><meta charset="utf-8"><title>CDP 兼容层自检</title>
<h1 id="h">Locator Selftest</h1>
<input id="email" type="text" placeholder="email">
<input id="pw" type="password">
<select id="s"><option value="a">甲</option><option value="b">乙</option></select>
<input id="cb" type="checkbox">
<button id="go" onclick="document.getElementById('out').textContent='clicked'">登录 不用了</button>
<div id="out"></div>
<div id="hidden" style="display:none">不可见</div>`,
    'utf8'
  );

  const PORT = 9511;
  const args = [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-gpu',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1280,800',
    'about:blank'
  ];
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true, detached: false });
  let conn1 = null;
  let ctx = null;

  try {
    let endpoint = '';
    try {
      endpoint = await waitCdpEndpoint(PORT);
      ok(true, 'F1 Edge 起来了并暴露 CDP 端点', endpoint.replace(/\/devtools\/browser\/.*/, '/devtools/browser/<id>'));
    } catch (e) {
      ok(false, 'F1 Edge 起来了并暴露 CDP 端点', e.message);
      return;
    }

    /* ------------------ 阶段 1：裸连接（只证明协议面干净） ------------------ */
    const { CdpConnection, CdpBrowser } = await import('../src/cdp/index.js');
    conn1 = await CdpConnection.connect(endpoint, { timeoutMs: 20000 });
    ok(conn1.isConnected(), 'F2 CdpConnection 连上了');

    const { targetId } = await conn1.send('Target.createTarget', { url: 'about:blank' });
    ok(Boolean(targetId), 'F3 Target.createTarget 建了 about:blank', targetId || '');
    const { sessionId } = await conn1.send('Target.attachToTarget', { targetId, flatten: true });
    ok(Boolean(sessionId), 'F4 attachToTarget(flatten) 拿到 sessionId');

    const ua = String(await evalRetry(conn1, sessionId, 'navigator.userAgent'));
    ok(/Edg\//.test(ua), 'F5 读到真实 UA 且含 Edg/', ua);

    const nav = await conn1.send('Page.navigate', { url: 'https://bot.sannysoft.com/' }, sessionId, {
      timeoutMs: 40000
    });
    const loaded = await waitReady(conn1, sessionId, 40000);
    const title = String(await evalRetry(conn1, sessionId, 'document.title || ""'));
    ok(!nav.errorText, 'F6 导航到 bot.sannysoft.com 没有协议错误', nav.errorText || 'ok');
    ok(loaded, 'F7 文档 readyState 到 complete');
    ok(title.length > 0, 'F8 读到非空 document.title', JSON.stringify(title));

    const summary1 = conn1.methodSummary();
    const banned1 = printMethods('阶段 1（裸连接）', summary1);
    ok(banned1.length === 0, 'F9 阶段 1 无 Runtime.enable / Runtime.addBinding', `${summary1.length} 种方法`);

    // 把阶段 1 那个还在拉资源的页面关掉，别让渲染进程堵着后面阶段的截图
    await conn1.send('Target.closeTarget', { targetId }).catch(() => {});
    await sleep(400);

    /* ------------------ 阶段 2：兼容层（page/context 形状） ------------------ */
    ctx = await CdpBrowser.connect(endpoint, { timeoutMs: 30000 });
    ok(ctx.isConnected(), 'G1 CdpBrowser.connect 返回可用 context');
    ctx.setDefaultTimeout(20000);

    const pagesBefore = ctx.pages();
    ok(Array.isArray(pagesBefore) && pagesBefore.length >= 1, 'G2 pages() 同步返回已有页面', `${pagesBefore.length} 个`);

    const page = pagesBefore[0] || (await ctx.newPage());
    const fileUrl = `file:///${htmlPath.replace(/\\/g, '/')}`;
    await page.goto(fileUrl, { waitUntil: 'load', timeout: 20000 });
    ok(page.url().startsWith('file:///'), 'G3 goto + url()（同步返回）', page.url().slice(0, 60));

    ok((await page.locator('#go').count()) === 1, 'G4 locator.count()');
    ok(await page.locator('button:has-text("不用了")').first().isVisible(), 'G5 :has-text("不用了") 命中中文按钮文案');
    ok(await page.locator('button:has-text("不存在的东西")').first().isVisible() === false, 'G6 :has-text 未命中时 isVisible=false');
    ok((await page.locator('#hidden').isVisible()) === false, 'G7 display:none 判为不可见');
    ok((await page.locator('input[type="password"]:visible').count()) === 1, 'G8 input[type="password"]:visible');

    await page.locator('#email').fill('cdp@example.com');
    ok((await page.locator('#email').inputValue()) === 'cdp@example.com', 'G9 fill + inputValue');

    await page.locator('button:has-text("不用了")').first().click({ timeout: 8000 });
    ok((await page.locator('#out').textContent()) === 'clicked', 'G10 click 的中心点真的点到了按钮');

    ok((await page.locator('select#s').locator('option').count()) === 2, 'G11 嵌套 locator（select 里的 option）');
    ok((await page.locator('#h').textContent()) === 'Locator Selftest', 'G12 textContent');

    await page.locator('#cb').check({ timeout: 5000 });
    ok((await page.locator('#cb').isChecked()) === true, 'G13 check + isChecked');

    ok((await page.locator('#hidden:not(:visible)').count()) === 1, 'G13a :not(:visible) 的否定判定');
    ok((await page.locator('button:has-text("不用了"), #go').count()) === 1, 'G13b 逗号列表取并集并去重');

    const sum = await page.evaluate((a, b) => a + b, 3, 4);
    ok(sum === 7, 'G14 evaluate(fn, ...args) 参数序列化', String(sum));

    const rs = await page.evaluate('document.readyState');
    ok(rs === 'complete', 'G15 evaluate(字符串表达式)');

    const shot = await page.screenshot({ path: shotPath });
    ok(Buffer.isBuffer(shot) && shot.length > 1000 && fs.existsSync(shotPath), 'G16 screenshot 落盘', `${shot.length}B`);

    const state = await ctx.storageState({ path: statePath });
    const stateOnDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    ok(
      Array.isArray(state.cookies) && Array.isArray(stateOnDisk.origins),
      'G17 storageState 形状是 { cookies, origins: [] }',
      `cookies=${state.cookies.length}`
    );

    const cookies = await ctx.cookies();
    ok(Array.isArray(cookies), 'G18 cookies() 能返回（Storage.getCookies，不需要 Network 域）', `${cookies.length} 个`);

    await page.waitForURL(/form\.html/, { timeout: 5000 });
    ok(true, 'G19 waitForURL 命中');

    // 阶段 2 的方法清单必须来自兼容层自己的连接（ctx.conn），不是阶段 1 的裸连接
    const summary2 = ctx.conn.methodSummary();
    const banned2 = printMethods('阶段 2（兼容层全程，含上面所有 locator 动作）', summary2);
    ok(banned2.length === 0, 'G20 兼容层全程也无 Runtime.enable / Runtime.addBinding', `${summary2.length} 种方法`);
    ok(
      summary2.some((m) => m.method === 'Page.enable'),
      'G21 Page 域已开（同步 url() 依赖 Page.frameNavigated 维护缓存）',
      ''
    );
    ok(
      !summary2.some((m) => m.method === 'Network.enable' || m.method === 'Fetch.enable'),
      'G22 没订阅请求事件/没装拦截时 Network 与 Fetch 域都没开',
      ''
    );

    const domains = summary2.map((m) => m.method.split('.')[0]);
    console.log(`\n  兼容层打开的 CDP 域: ${[...new Set(domains)].join(', ')}`);
    ok(!summary2.some((m) => m.method === 'Runtime.enable'), 'G23 Runtime 域从未被 enable');

    await page.close().catch(() => {});
  } finally {
    try {
      if (ctx) await ctx.close();
    } catch {
      /* ignore */
    }
    try {
      if (conn1) conn1.close();
    } catch {
      /* ignore */
    }
    killTree(child.pid);
    await sleep(600);
    const cleaned = rmrf(tmpRoot);
    const stillOn = await (async () => {
      try {
        await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1200) });
        return true;
      } catch {
        return false;
      }
    })();
    ok(!stillOn, 'H1 收尾：CDP 端口已关闭（Edge 进程树已清）');
    ok(cleaned, 'H2 收尾：临时 profile 目录已删干净', tmpRoot);
  }
}

/* ==================================================================== *
 * 主流程
 * ==================================================================== */

async function main() {
  console.log('=== CDP 直连兼容层自检（src/cdp/）===');
  console.log(`cwd ${ROOT} · node ${process.version} · ${LIVE ? '含真机冒烟' : '仅静态（加 --live 跑真机）'}`);

  staticChecks();
  if (LIVE) {
    await liveChecks();
  } else {
    console.log('\n（--live 未指定：跳过真实 Edge 冒烟）');
  }

  console.log('');
  if (failures.length) {
    console.log(`红项 ${failures.length} 个：`);
    for (const f of failures) console.log(`  - ${f}`);
  }
  console.log(`通过 ${passed}/${passed + failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n自检脚本自身崩了: ${e && e.stack ? e.stack : e}`);
  console.log(`通过 ${passed}/${passed + failed + 1}`);
  process.exit(1);
});
