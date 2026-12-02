#!/usr/bin/env node
/**
 * 静态断言：watchlogin（只监听不导航）+ 任务去重（DUPLICATE_JOB）+ 网页面板合并
 *
 * 为什么要有这个脚本 —— 两条真实事故，都靠「源码层面的硬约束」才防得住：
 *
 *   1) 2026-12 用户手动在 Edge 窗口里过验证码，另一条命令触发 login 动作；
 *      loginGoogle 第一步就探活 + 打开登录页，把用户正在操作的页面导航走，会话报废
 *      （日志：00:34:46 打开登录页 紧跟 00:34:40 检查当前登录态，浏览器随后 exit code=-1）。
 *      修法是新增 watchlogin：只读 cookie 指纹，绝不导航。
 *      → 所以这里最硬的一条断言是：watchForLogin 函数体里**不许出现** goto/fill/click 调用。
 *
 *   2) 2026-12 「任务越开越多，一直能开登录任务」：runner.submit 不去重，
 *      同一账号连点几次就排几条 login，串行执行时后一条把前一条的现场冲掉。
 *      → 断言 submit 里有 DUPLICATE_JOB、同时看 queued 与 running，server.js 回 409。
 *
 * 用法：
 *   node scripts/test-watch-login.js           # 纯静态（无依赖、无浏览器、不写任何文件）
 *   node scripts/test-watch-login.js --ui      # 追加 Electron 渲染层断言（桩 preload + 真实 index.html）
 *
 * 静态部分只读文件，不 import 被测模块（避免把 playwright/browser 副作用带进来），
 * 也不碰 data/db.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const rel = (p) => path.join(ROOT, p);

const WITH_UI = process.argv.includes('--ui');

let total = 0;
let failed = 0;
const rows = [];

function ok(title, pass, detail) {
  total++;
  if (!pass) failed++;
  rows.push({ title, pass: Boolean(pass), detail: detail == null ? '' : String(detail) });
  return pass;
}

function read(p) {
  try {
    return fs.readFileSync(rel(p), 'utf8');
  } catch {
    return '';
  }
}

/** 取一个顶层 `export async function NAME(...)` 的函数体（到第一个行首 `}` 为止） */
function exportFnBody(src, name) {
  const start = src.indexOf(`export async function ${name}`);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return end < 0 ? src.slice(start) : src.slice(start, end + 2);
}

/** 取一个 class 方法体（缩进 2 的方法，到第一个 `\n  }` 为止） */
function methodBody(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return '';
  const end = src.indexOf('\n  }\n', start);
  return end < 0 ? src.slice(start) : src.slice(start, end + 4);
}

/** 统计某段文本里「作为调用出现」的次数：`goto(` / `fill(` / `click(` */
function countCalls(body, fn) {
  return (body.match(new RegExp(`\\b${fn}\\s*\\(`, 'g')) || []).length;
}

/* ------------------------------------------------------------------ *
 * 1. watchForLogin：只监听，不导航
 * ------------------------------------------------------------------ */
const loginSrc = read('src/google/login.js');
const watchBody = exportFnBody(loginSrc, 'watchForLogin');

ok('login.js 导出 watchForLogin', /export async function watchForLogin\s*\(/.test(loginSrc));
ok('watchForLogin 函数体非空（能被静态提取）', watchBody.length > 200, `${watchBody.length} 字符`);

const callGoto = countCalls(watchBody, 'goto');
const callFill = countCalls(watchBody, 'fill');
const callClick = countCalls(watchBody, 'click');
ok('watchForLogin 不调用 goto()', callGoto === 0, `命中 ${callGoto} 次`);
ok('watchForLogin 不调用 fill()', callFill === 0, `命中 ${callFill} 次`);
ok('watchForLogin 不调用 click()', callClick === 0, `命中 ${callClick} 次`);
ok('watchForLogin 里 probeLogin 用 navigate: false', /navigate:\s*false/.test(watchBody));
ok(
  'watchForLogin 里没有 navigate: true（任何一次导航都会毁掉用户现场）',
  !/navigate:\s*true/.test(watchBody)
);
ok('watchForLogin 用 page.isClosed() 判页面已关', /page\.isClosed\s*\(/.test(watchBody));
ok('watchForLogin 返回 page_closed 分支', /reason:\s*'page_closed'/.test(watchBody));
ok('watchForLogin 返回 timeout 分支', /reason:\s*'timeout'/.test(watchBody));
ok('watchForLogin 有 onTick 心跳回调', /onTick/.test(watchBody));
ok('watchForLogin 邮箱校验走 readSignedInEmail（只读 innerText）', /readSignedInEmail\s*\(/.test(watchBody));
ok('watchForLogin 不自己写 storageState（落盘归 runner）', !/saveStorageState/.test(watchBody));

/* ------------------------------------------------------------------ *
 * 2. runner：ACTIONS / doWatchLogin / submit 去重
 * ------------------------------------------------------------------ */
const runnerSrc = read('src/runner.js');
const actionsBody = (runnerSrc.match(/export const ACTIONS = \[[\s\S]*?\];/) || [''])[0];
ok("runner ACTIONS 含 'watchlogin'", /'watchlogin'/.test(actionsBody), actionsBody.replace(/\s+/g, ' ').slice(0, 120));
ok("runner handle() 分发 watchlogin", /case 'watchlogin':\s*\n\s*return this\.doWatchLogin\(account, job\)/.test(runnerSrc));
ok('runner 从 login.js 引入 watchForLogin', /import \{[^}]*watchForLogin[^}]*\} from '\.\/google\/login\.js'/.test(runnerSrc));

const dwBody = methodBody(runnerSrc, 'async doWatchLogin(account, job)');
ok('doWatchLogin 存在且非空', dwBody.length > 300, `${dwBody.length} 字符`);
ok('doWatchLogin 调 watchForLogin(', /watchForLogin\s*\(/.test(dwBody));
ok('doWatchLogin 成功分支 saveStorageState(落盘)', /saveStorageState\s*\(/.test(dwBody));
ok('doWatchLogin 写 setStatus / addHistory', /setStatus\s*\(/.test(dwBody) && /addHistory\s*\(/.test(dwBody));
ok('doWatchLogin 不调用 loginGoogle（那会导航）', !/loginGoogle\s*\(/.test(dwBody));
ok("doWatchLogin 用 'probe' 代理策略（只读动作）", /ensureSession\(account,\s*'probe'\)/.test(dwBody));
ok('doWatchLogin 读 config.login.watchPollMs', /watchPollMs/.test(dwBody));
ok('doWatchLogin 关窗后不 keepOpen', /keepOpen:\s*keepAlive/.test(dwBody));

const submitBody = methodBody(runnerSrc, 'submit({ accountId, action, params = {} })');
ok('submit 存在且非空', submitBody.length > 200, `${submitBody.length} 字符`);
ok('submit 去重抛 DUPLICATE_JOB', /DUPLICATE_JOB/.test(submitBody));
ok('submit 去重同时看 queued 与 running', /'queued'/.test(submitBody) && /'running'/.test(submitBody));
ok('submit 错误里带 existingJobId', /existingJobId/.test(submitBody));
ok(
  'submit 先去重再入队（去重判定在 jobs.set 之前）',
  (() => {
    const dup = submitBody.indexOf('DUPLICATE_JOB');
    const set = submitBody.indexOf('this.jobs.set');
    return dup > 0 && set > dup;
  })()
);

/* ------------------------------------------------------------------ *
 * 3. server：409 + existingJobId
 * ------------------------------------------------------------------ */
const serverSrc = read('src/server.js');
ok('server.js 回 409', /sendJson\(res,\s*409/.test(serverSrc));
ok('server.js 409 带 existingJobId', /409[^)]{0,200}existingJobId|existingJobId[^;]{0,200}409/s.test(serverSrc));
ok(
  'server.js 捕获 DUPLICATE_JOB（单条接口）',
  /e\.code === 'DUPLICATE_JOB'/.test(serverSrc)
);
ok('server.js 批量接口逐条跳过重复（不再整批 500）', /skipped\.push\(\{[^}]*existingJobId/.test(serverSrc));

/* ------------------------------------------------------------------ *
 * 4. config：watchPollMs
 * ------------------------------------------------------------------ */
const configSrc = read('src/config.js');
ok('config.login.watchPollMs 存在（默认 3000）', /watchPollMs:\s*3000/.test(configSrc));

/* ------------------------------------------------------------------ *
 * 5. 渲染层：watchlogin 菜单项 + 重复任务禁用 + 面板合并
 * ------------------------------------------------------------------ */
const appSrc = read('gugugaga-desktop/renderer/app.js');
const htmlSrc = read('gugugaga-desktop/renderer/index.html');

ok("app.js 含 'watchlogin'", /'watchlogin'/.test(appSrc));
ok('app.js 行动作表里有「监听登录」', /\[\s*'watchlogin'\s*,\s*'监听登录'\s*\]/.test(appSrc));
ok('app.js 「浏览器」菜单组含 watchlogin', /ROW_MENU_BROWSER\s*=\s*\[[^\]]*'watchlogin'/.test(appSrc));
ok(
  'app.js watchlogin 走 data-act 分发（点击后统一走 runAccountAction）',
  /action === 'watchlogin'/.test(appSrc) && /runAccountAction\(/.test(appSrc)
);
ok('app.js 409 当提示而非报错（isDuplicateJob）', /function isDuplicateJob/.test(appSrc) && /existingJobId/.test(appSrc));
ok(
  'app.js 行渲染按「同动作排队/执行」禁用按钮',
  /function busyActionsOf/.test(appSrc) && /busy\.has\(realAct\)/.test(appSrc) && /已有相同任务在排队\/执行/.test(appSrc)
);
ok('app.js 任务表参与行渲染（loadJobsQuiet 静默刷新）', /function loadJobsQuiet/.test(appSrc) && /loadJobsQuiet\(\)/.test(appSrc));

ok('index.html 不再含 id="page-panel"（独立面板页已删）', !/id="page-panel"/.test(htmlSrc));
ok('index.html 侧栏不再含 data-page="panel"', !/data-page="panel"/.test(htmlSrc));
ok('index.html 侧栏只剩 5 项', (htmlSrc.match(/class="nav-item"/g) || []).length === 5, `${(htmlSrc.match(/class="nav-item"/g) || []).length} 项`);
ok('index.html 账号页有「内嵌面板」按钮', /id="btnEmbedPanel"[^>]*>内嵌面板</.test(htmlSrc));
ok(
  'index.html 的 <webview id="wv"> 落在账号页 section 内（合并后位置变了）',
  (() => {
    const acc = htmlSrc.indexOf('id="page-accounts"');
    const wv = htmlSrc.indexOf('id="wv"');
    const panel = htmlSrc.indexOf('id="panelEmbed"');
    const tasks = htmlSrc.indexOf('id="page-tasks"');
    return acc > 0 && wv > acc && panel > acc && tasks > wv;
  })()
);
ok('index.html 折叠区默认 hidden', /id="panelEmbed" hidden/.test(htmlSrc));
ok(
  'index.html 折叠区标题栏右侧有「在浏览器打开」',
  (() => {
    const panel = htmlSrc.indexOf('id="panelEmbed"');
    const sec = panel < 0 ? '' : htmlSrc.slice(panel, panel + 900);
    return /id="btnPanelExternal"[^>]*>在浏览器打开</.test(sec);
  })()
);
ok('app.js 折叠状态记内存（state.embedOpen，默认 false）', /embedOpen:\s*false/.test(appSrc) && /function setEmbedOpen/.test(appSrc));
ok('app.js 服务未就绪时显示占位', /EMBED_EMPTY_TEXT/.test(appSrc) && /panelEmbedEmpty/.test(appSrc));

/* ------------------------------------------------------------------ *
 * 6. （可选）Electron 渲染层断言：桩 preload + 真实 index.html + 真实 app.js
 * ------------------------------------------------------------------ */
async function runUi() {
  const { chromium } = await import('playwright-core');

  let html = read('gugugaga-desktop/renderer/index.html');
  const appJsPath = rel('gugugaga-desktop/renderer/app.js');
  if (!html || !fs.existsSync(appJsPath)) {
    ok('[ui] 渲染层文件可读', false, 'index.html / app.js 缺失');
    return;
  }
  // 去 CSP（file:// 下 script-src 'self' 会挡东西）、去外链样式、把 <script src> 指向真实 app.js 的绝对 file:// 地址。
  // 走真实文件而不是 page.setContent：setContent 内部是 document.write，会把内联脚本重复执行一次
  // （实测报 "Identifier '$' has already been declared"），DOM 结构仍是真实 index.html。
  const appUrl = `file:///${appJsPath.replace(/\\/g, '/')}`;
  html = html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, '')
    .replace(/<link rel="stylesheet"[^>]*>/i, '')
    .replace('src="app.js"', `src="${appUrl}"`);
  const harness = path.join(os.tmpdir(), `ggg-ui-harness-${process.pid}.html`);
  fs.writeFileSync(harness, html, 'utf8');

  // 桩 preload：只实现 renderer 真正用到的那几个通道（形状必须与 main.js 的 preload 一致）
  const bridge = `
    const ACCOUNT = {
      id: 'acc-1', email: 'stub@gmail.com', status: 'pending', role: 'master', capacity: 5,
      timezone: 'Asia/Shanghai', locale: 'zh-CN', proxy: '', fingerprint: null, history: [],
      slots: { used: 0, capacity: 5, free: 5, overCapacity: false }, live: false
    };
    const JOBS = [{ id: 'job-queued-login', accountId: 'acc-1', action: 'login', state: 'queued',
                    createdAt: Date.now(), startedAt: 0, endedAt: 0, result: null, error: '' }];
    window.__calls = [];
    window.desk = {
      platform: 'win32',
      versions: { electron: '0.0.0-stub', node: '0.0.0', chrome: '0' },
      api: async (method, p) => {
        window.__calls.push(method + ' ' + p);
        if (p.indexOf('/api/accounts') === 0) return { ok: true, status: 200, data: { accounts: [ACCOUNT], stats: {}, runtime: {}, jobs: JOBS } };
        if (p.indexOf('/api/jobs') === 0) return { ok: true, status: 200, data: { ok: true, jobs: JOBS, runtime: {} } };
        if (p.indexOf('/api/config') === 0) return { ok: true, status: 200, data: { ok: true, config: {}, meta: {} } };
        return { ok: true, status: 200, data: { ok: true } };
      },
      status: async () => ({ state: 'running', baseUrl: 'http://127.0.0.1:8787', appRoot: 'C:/stub' }),
      service: async () => ({ state: 'running', baseUrl: 'http://127.0.0.1:8787' }),
      onState: () => {}, onLog: () => {}, onGoto: () => {}, onEvent: () => {},
      tail: async () => [], shell: async () => true, app: async () => true,
      settings: { get: async () => ({}), set: async () => ({}) }
    };
  `;

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    await page.addInitScript(bridge);
    await page.goto(`file:///${harness.replace(/\\/g, '/')}`, { waitUntil: 'load' });

    const navCount = await page.locator('.nav-item[data-page]').count();
    ok('[ui] 侧栏只剩 5 项', navCount === 5, `${navCount} 项`);
    const navText = await page.locator('.nav').innerText();
    ok('[ui] 侧栏没有「网页面板」', !navText.includes('网页面板'), navText.replace(/\s+/g, ' '));

    // 切到账号页（真实路由）
    await page.locator('.nav-item[data-page="accounts"]').click();
    await page.waitForSelector('#tblAccounts tbody tr', { timeout: 8000 });

    ok('[ui] 账号页有「内嵌面板」按钮', (await page.locator('#btnEmbedPanel').count()) === 1);
    ok('[ui] 折叠区默认不可见', await page.locator('#panelEmbed').isHidden());
    await page.locator('#btnEmbedPanel').click();
    ok('[ui] 点开后折叠区出现', await page.locator('#panelEmbed').isVisible());
    ok('[ui] 折叠区里有 webview 容器', (await page.locator('#panelEmbed #wv').count()) === 1);
    ok(
      '[ui] webview 已指向服务 baseUrl',
      (await page.locator('#wv').getAttribute('src')) === 'http://127.0.0.1:8787',
      await page.locator('#wv').getAttribute('src')
    );

    // 「⋯」菜单里必须有 watchlogin
    await page.locator('#tblAccounts tbody tr button[data-more]').first().click();
    await page.waitForSelector('#accRowMenu', { timeout: 5000 });
    const menuText = await page.locator('#accRowMenu').innerText();
    ok('[ui] ⋯ 菜单里能看到「监听登录」', menuText.includes('监听登录'), menuText.replace(/\s+/g, ' '));
    ok(
      '[ui] ⋯ 菜单里的 watchlogin 按钮带 data-act',
      (await page.locator('#accRowMenu button[data-act="watchlogin"]').count()) === 1
    );
    await page.keyboard.press('Escape');

    // 去重：桩里有一条 queued 的 login → 该账号的登录按钮必须禁用
    const loginBtn = page.locator('#tblAccounts tbody tr button[data-act="login"]').first();
    if ((await loginBtn.count()) === 0) {
      // 行主按钮是 launch/chain/close；logged_in 时才把 launch 换成 login，所以这里走菜单判定
      await page.locator('#tblAccounts tbody tr button[data-more]').first().click();
      await page.waitForSelector('#accRowMenu', { timeout: 5000 });
      const disabled = await page.locator('#accRowMenu button[data-act="login"]').first().isDisabled();
      ok('[ui] 已有 queued 的 login 时，菜单里的「登录」被禁用', disabled);
      await page.keyboard.press('Escape');
    } else {
      ok('[ui] 已有 queued 的 login 时，登录按钮被禁用', await loginBtn.isDisabled());
    }
  } catch (e) {
    ok('[ui] 渲染层断言跑通', false, String((e && e.message) || e).split('\n')[0].slice(0, 200));
  } finally {
    await browser.close().catch(() => {});
    try {
      fs.unlinkSync(harness);
    } catch {
      /* 临时文件清不掉不影响结论 */
    }
  }
}

if (WITH_UI) {
  await runUi();
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */
const pad = (s, n) => String(s).padEnd(n, ' ');
for (const r of rows) {
  const mark = r.pass ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${pad(r.title, 58)}${r.detail ? `  ${r.detail}` : ''}`);
}
const passed = total - failed;
console.log('');
console.log(failed === 0 ? `全部通过：${passed}/${total}` : `失败 ${failed} 项：${passed}/${total} 通过`);

// 结尾自检：确认本脚本没有写过 data/db.json（纯读断言的一种）
try {
  const dbPath = rel('data/db.json');
  if (fs.existsSync(dbPath)) {
    const st = fs.statSync(dbPath);
    console.log(`（只读校验）data/db.json 未被本脚本写入，mtime=${st.mtime.toISOString()}`);
  }
} catch {
  /* 没有 db.json 也无所谓 */
}

process.exit(failed === 0 ? 0 : 1);
