#!/usr/bin/env node
/**
 * 客户端能力静态契约 + Electron 真实 DOM 断言（纯静态，不启服务）。
 *
 *   node scripts/test-client-api.js        # 只跑静态断言（默认，零依赖、ms 级）
 *   node scripts/test-client-api.js --ui   # 再跑 Electron 隐藏窗口，加载真实 renderer/index.html
 *
 * 静态部分守的是「接口与界面入口存在」：
 *   - ROW_ACTIONS 里有 warmup / qrdowngrade
 *   - set-browser / reset-profile 的 data-act 通路
 *   - server.js 的 /profile 路由 + deleteProfile 导入
 *   - PATCH /api/config 与 PATCH /api/accounts/:id 的白名单
 *   - browser.js 的 deleteProfile（profilesDir 越界校验 + closeSession）
 *   - index.html 的设置字段 id、7 组 details、ovStealth
 *
 * --ui 部分守的是「渲染出来真的是这样」：隐藏窗口 + 桩 preload 加载真实 index.html，
 * 断言主按钮 3 个、⋯ 菜单 ≥8 项、详情抽屉字段、批量计数联动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESK = path.join(ROOT, 'gugugaga-desktop');
const rel = (...p) => path.join(ROOT, ...p);
const readRel = (p) => {
  try {
    return fs.readFileSync(rel(p), 'utf8');
  } catch {
    return '';
  }
};

let pass = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}${detail ? ` · ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? ` · ${detail}` : ''}`);
    console.log(`FAIL  ${name}${detail ? ` · ${detail}` : ''}`);
  }
  return Boolean(cond);
}

/* ==================================================================== *
 * 一、静态契约
 * ==================================================================== */
console.log('--- 静态契约 ---');

const server = readRel('src/server.js');
const browserSrc = readRel('src/browser.js');
const appSrc = readRel('gugugaga-desktop/renderer/app.js');
const html = readRel('gugugaga-desktop/renderer/index.html');

ok('src/server.js 可读', server.length > 1000, `${server.length} 字节`);
ok('src/browser.js 可读', browserSrc.length > 1000, `${browserSrc.length} 字节`);
ok('renderer/app.js 可读', appSrc.length > 1000, `${appSrc.length} 字节`);
ok('renderer/index.html 可读', html.length > 1000, `${html.length} 字节`);

// 1) ROW_ACTIONS 定义块
const rowBlock = /const ROW_ACTIONS = \[([\s\S]*?)\n  \];/.exec(appSrc);
ok('app.js: 找到 ROW_ACTIONS 定义块', Boolean(rowBlock));
const rowBody = rowBlock ? rowBlock[1] : '';
ok("app.js: ROW_ACTIONS 含 'warmup'", /\[\s*'warmup'\s*,\s*'预热'\s*\]/.test(rowBody));
ok("app.js: ROW_ACTIONS 含 'qrdowngrade'", /\[\s*'qrdowngrade'\s*,\s*'QR降级'\s*\]/.test(rowBody));
ok("app.js: ROW_ACTIONS 含 'set-browser'", rowBody.includes("'set-browser'"));
ok("app.js: ROW_ACTIONS 含 'reset-profile'", rowBody.includes("'reset-profile'"));

// 2) data-act 通路：行按钮统一用 data-act 分发
ok(
  'app.js: 行按钮用 data-act 渲染并分发',
  appSrc.includes("'data-act': act") && appSrc.includes("button[data-act]"),
  "data-act + closest('button[data-act]')"
);
ok(
  'app.js: set-browser / reset-profile 有本地分支',
  appSrc.includes("act === 'set-browser'") && appSrc.includes("act === 'reset-profile'")
);
ok('app.js: 主按钮固定 3 个（ROW_PRIMARY）', /const ROW_PRIMARY = \['launch', 'chain', 'close'\]/.test(appSrc));
ok(
  'app.js: 行上有「⋯」菜单按钮',
  appSrc.includes("'data-more'") && appSrc.includes("id: 'accRowMenu'")
);

// 3) index.html 设置字段
const SETTING_IDS = [
  'setMode',
  'setAttach',
  'setChallengeWait',
  'setOtpWait',
  'setStepTimeout',
  'setInviteLimit',
  'setProxyCheckUrl',
  'setRequireProxy',
  'setAuthInSidecar',
  'setForceTz',
  'setForceLocale',
  'setWarmupEnabled',
  'setStealth',
  'setProfileBytes'
];
const missingIds = SETTING_IDS.filter((id) => !html.includes(`id="${id}"`));
ok('index.html: 14 个设置字段 id 齐全', missingIds.length === 0, missingIds.length ? `缺 ${missingIds.join(',')}` : `${SETTING_IDS.length} 个`);

// setMode 5 个选项且含 edge（这条只做静态旁证，真正的 DOM 断言在 --ui）
const setModeBlock = /<select id="setMode"[\s\S]*?<\/select>/.exec(html);
const setModeOptions = setModeBlock ? (setModeBlock[0].match(/<option /g) || []).length : 0;
ok('index.html: setMode 有 5 个 option', setModeOptions === 5, String(setModeOptions));
ok('index.html: setMode 含 edge', Boolean(setModeBlock) && setModeBlock[0].includes('value="edge"'));

// 4) 概览 ovStealth
ok('index.html: 概览含 #ovStealth', html.includes('id="ovStealth"'));
ok('app.js: 回填 #ovStealth', appSrc.includes("$('#ovStealth')"));

// 指纹注入总闸：DEFAULTS 必须有 stealth.enabled，且三处判定一致（缺省即 true）
const configSrc = readRel('src/config.js');
ok('src/config.js: DEFAULTS 含 stealth: { enabled: true }', /stealth:\s*\{\s*enabled:\s*true\s*\}/.test(configSrc));
ok('browser.js: useStealth 用 config.stealth?.enabled !== false', browserSrc.includes('config.stealth?.enabled !== false'));
ok(
  'app.js: 概览与设置回填都用 ?.enabled !== false（缺省即开）',
  appSrc.includes('cfg.stealth?.enabled !== false') && appSrc.includes('c.stealth?.enabled !== false')
);

// 5) 7 组 details
const grpCount = (html.match(/<details class="grp"/g) || []).length;
ok('index.html: 设置页 7 组 details', grpCount === 7, String(grpCount));

// 6) profile 路由 + 导入
ok('server.js: 有 GET/DELETE /api/accounts/:id/profile 路由', server.includes('/profile$') && server.includes('mProfile'));
ok('server.js: 有 POST /api/accounts/:id/profile/reset 路由', server.includes('profile\\/reset$') && server.includes('mProfileReset'));
ok('server.js: import 了 deleteProfile', /import\s*\{[^}]*deleteProfile[^}]*\}\s*from\s*'\.\/browser\.js'/.test(server));

// 6a) 独立 QR 页契约：/status 轮询 + 页内确认 + 人工确认先 manual_confirmed（探测成功才 clean）
ok(
  'server.js: QR 独立页与状态端点存在',
  server.includes('/qr-status') && server.includes('/qr-resolve') && server.includes('const mQrView')
);
ok(
  'server.js: QR 确认先置 manual_checking（runner 复核后才转 manual_confirmed，不直接判 clean）',
  server.includes("state: 'manual_checking'") && server.includes('qr-resolve')
);
ok(
  'server.js: QR 换新上限复用 runner QR_REFRESH_LIMIT',
  /import\s*\{[^}]*QR_REFRESH_LIMIT[^}]*\}\s*from\s*'\.\/runner\.js'/.test(server)
);

// 6b) live 徽标判活（回归：已退出的实例不能再显示「有窗口」）
//     旧代码是 Boolean(liveSessions.get(acc.id))，只问 Map 有没有 key，
//     浏览器退出后记录还在，徽标就常亮 —— 用户看到的「点了没反应」。
ok(
  'server.js: 顶部 import 了 isSessionAlive / getSession',
  /import\s*\{[^}]*\bisSessionAlive\b[^}]*\}\s*from\s*'\.\/browser\.js'/.test(server) &&
    /import\s*\{[^}]*\bgetSession\b[^}]*\}\s*from\s*'\.\/browser\.js'/.test(server)
);
ok(
  'server.js: 没有裸的 Boolean(liveSessions.get(acc.id))',
  !server.includes('liveSessions.get(acc.id)'),
  server.includes('liveSessions.get(acc.id)') ? '仍有只看 Map key 的写法' : '全部走 getSession + isSessionAlive'
);

const avBlock = /function accountView\(acc[\s\S]*?\n\}/.exec(server);
const avSrc = avBlock ? avBlock[0] : '';
ok('server.js: 找到 accountView 定义块', Boolean(avSrc));
// live 的赋值链必须经过 isSessionAlive（先取 session 再判活，避免重复 getSession）
ok(
  'server.js: accountView 的 live 赋值含 isSessionAlive',
  /const\s+live\s*=\s*Boolean\(\s*liveSession\s*&&\s*isSessionAlive\(\s*liveSession\s*\)\s*\)/.test(avSrc) &&
    /live:\s*live\b/.test(avSrc),
  'const live = Boolean(liveSession && isSessionAlive(liveSession)) → live: live'
);
// 死 session 不能再泄漏 kind（否则 UI 仍显示 kind=edge）
ok(
  'server.js: liveKind 基于判活后的 session',
  /liveKind:\s*live\s*\?/.test(avSrc) && !/liveKind:\s*liveSession\?\.kind\s*\|\|/.test(avSrc)
);

// 6c) /api/health：Map 真实大小 + 判活条数两个字段都要在
const healthStart = server.indexOf("p === '/api/health'");
const healthBlock = healthStart >= 0 ? server.slice(healthStart, healthStart + 700) : '';
ok('server.js: 找到 GET /api/health 处理块', Boolean(healthBlock));
ok(
  '/api/health: 同时有 liveSessions（Map 大小）与 liveSessionsAlive（判活数）',
  /liveSessions:\s*liveSessions\.size/.test(healthBlock) && /liveSessionsAlive:/.test(healthBlock)
);
ok(
  '/api/health: liveSessionsAlive 走 countAliveSessions 判活（不是直接抄 size）',
  /liveSessionsAlive:\s*countAliveSessions\(\)/.test(healthBlock) &&
    /function countAliveSessions\(\)[\s\S]*?isSessionAlive\(s\)/.test(server)
);

// 7) PATCH /api/config 白名单
const cfgStart = server.indexOf("p === '/api/config')");
const cfgEnd = server.indexOf('saveConfig(patch)', cfgStart);
const cfgBlock = cfgStart >= 0 && cfgEnd > cfgStart ? server.slice(cfgStart, cfgEnd) : '';
ok('server.js: 找到 PATCH /api/config 处理块', Boolean(cfgBlock));
for (const key of ['attachEndpoint', 'proxy', 'warmup', 'fingerprint', 'webrtc', 'stealth']) {
  ok(`PATCH /api/config 白名单含 ${key}`, cfgBlock.includes(`'${key}'`));
}
ok('PATCH /api/config 接受 auth（首启超管凭据，超管专属）', cfgBlock.includes('body.auth'));
ok('PATCH /api/config 落盘前剥离密钥掩码（stripMaskedSecrets）', cfgBlock.includes('stripMaskedSecrets'));

// 8) PATCH /api/accounts/:id 白名单
const accPatch = /if \(mAcc && method === 'PATCH'\) \{([\s\S]*?)\n    \}/.exec(server);
const accPatchBody = accPatch ? accPatch[1] : '';
const accAllow = /const allow = \[([\s\S]*?)\]/.exec(accPatchBody);
ok('server.js: 找到 PATCH /api/accounts/:id 处理块', Boolean(accPatchBody));
ok("PATCH /api/accounts/:id 白名单含 'browser'", Boolean(accAllow) && accAllow[1].includes("'browser'"));
ok(
  'PATCH /api/accounts/:id 校验 browser 取值',
  accPatchBody.includes('ACCOUNT_BROWSERS') && /ACCOUNT_BROWSERS\s*=\s*\[\s*''\s*,\s*'chrome'\s*,\s*'edge'\s*,\s*'system'\s*\]/.test(server)
);

// 9) browser.js deleteProfile
ok('browser.js: 导出 deleteProfile', /export\s+async\s+function\s+deleteProfile\s*\(/.test(browserSrc));
const delBody = /export async function deleteProfile\(account\) \{([\s\S]*?)\n\}/.exec(browserSrc);
const delSrc = delBody ? delBody[1] : '';
ok('browser.js: deleteProfile 内先 closeSession 释放锁', delSrc.includes('closeSession(id)'));
ok(
  'browser.js: deleteProfile 走 profilesDir 越界校验',
  browserSrc.includes('function profilesRoot()') &&
    browserSrc.includes('config.profilesDir') &&
    browserSrc.includes('path.relative(root, dir)')
);
ok('browser.js: deleteProfile 用 rmSync(recursive, force)', delSrc.includes('fs.rmSync(dir, { recursive: true, force: true })'));
ok('browser.js: 导出 profileStats / profilePathFor', /export function profileStats/.test(browserSrc) && /export function profilePathFor/.test(browserSrc));

// 10) 危险模式（客户端审计口径：innerHTML 只有清空、无 eval）
const innerHTMLAssign = (appSrc.match(/innerHTML\s*=/g) || []).length;
ok('app.js: 没有 innerHTML 赋值', innerHTMLAssign === 0, String(innerHTMLAssign));
ok('app.js: 没有 eval / new Function', !/\beval\s*\(/.test(appSrc) && !/new\s+Function\s*\(/.test(appSrc));

/* ==================================================================== *
 * 二、Electron 真实 DOM（--ui）
 * ==================================================================== */
const FIXTURE_PRELOAD = `
const { contextBridge } = require('electron');

// 指纹注入总闸的三种形态：'false' → {enabled:false}；'true' → {enabled:true}；
// 'null' → 整个键缺失（老 settings.json / DEFAULTS 没这个键时的真实形状）
const STEALTH_RAW = process.env.TEST_STEALTH || 'false';
const STEALTH =
  STEALTH_RAW === 'null' ? null : { enabled: STEALTH_RAW === 'true' };

const FULL = {
  'aaaa0001': {
    id: 'aaaa0001', email: 'master.a@gmail.com', label: '主号', tags: ['母号', 'tagA'],
    role: 'master', parentId: '', parentEmail: '', capacity: 5, inviteState: 'none', groupKey: 'g1',
    status: 'logged_in', statusLabel: '已登录', statusDetail: '最近一次登录成功，无异常。',
    lastLoginAt: 1700000000000, lastCheckAt: 1700000100000,
    proxy: 'http://u:p@1.2.3.4:8080', proxyMasked: 'http://u:***@1.2.3.4:8080',
    proxyInfo: { ok: true, exitIp: '5.6.7.8', country: 'US', timezone: 'America/New_York', ms: 210, checkedAt: 1700000200000 },
    stats: { loginOk: 3, loginFail: 1, familySent: 4, paymentsClosed: 2 },
    history: [
      { ts: 1700000300000, action: 'login', ok: true, detail: 'ok' },
      { ts: 1700000400000, action: 'chain', ok: false, detail: 'family 超时' }
    ],
    live: false, liveKind: '',
    fingerprint: {
      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: 'Win32', locale: 'en-US', languages: 'en-US,en',
      timezone: 'America/New_York', timezoneSource: 'proxy-geo',
      screen: '1920x1080', viewport: '1280x720', cores: 8, memory: '8GB',
      gpu: '跟随真实硬件（未改写）', canvasSeed: 123456, seed: 'abcd'
    }
  },
  'bbbb0002': {
    id: 'bbbb0002', email: 'child.a1@gmail.com', label: '子1', tags: [],
    role: 'child', parentId: 'aaaa0001', parentEmail: 'master.a@gmail.com', capacity: 5,
    inviteState: 'joined', groupKey: 'g1',
    status: 'pending', statusLabel: '待处理', statusDetail: '',
    proxy: '', proxyMasked: '', proxyInfo: null,
    stats: { loginOk: 0, loginFail: 0, familySent: 0, paymentsClosed: 0 }, history: [],
    live: false, liveKind: '',
    fingerprint: { ua: 'UA-child', platform: 'Win32', locale: 'en-US', timezone: 'America/New_York', screen: '1366x768', viewport: '1280x720', cores: 4, memory: '8GB', gpu: 'x', canvasSeed: 1 }
  }
};

const TREE = [
  Object.assign({}, FULL['aaaa0001'], {
    slots: { used: 1, capacity: 5, free: 4, overCapacity: false },
    children: [Object.assign({}, FULL['bbbb0002'])]
  })
];

const CONFIG = {
  browserMode: 'edge', headless: false, maxConcurrentInstances: 3, launchStaggerMs: 1500,
  attachEndpoint: 'http://127.0.0.1:9222', proxyCheckUrl: 'http://api.ipify.org/?format=json',
  locale: 'zh-CN', keepBrowserOpenOnError: true, stateSaveAfterTask: true,
  // 指纹注入总闸：由 TEST_STEALTH 控制（'false' | 'true' | 'null'）—— 'null' 模拟
  // 「老配置里根本没有 stealth 键」的场景，用来卡界面「缺省即开」这条。
  stealth: STEALTH,
  login: { retry: 1, stepTimeoutMs: 45000, challengeWaitMs: 300000, otpWaitSeconds: 45 },
  family: { perAccountInviteLimit: 5, autoInviteChildren: true, autoAcceptOnChildChain: true },
  payments: { closeReasonIndex: 0, settingsUrl: 'https://pay.google.com/gp/w/u/0/home/settings' },
  proxy: { requireForLogin: false, authInSidecar: 'switch-chrome', rebuildOnDirectForLogin: false },
  fingerprint: { forceTimezone: 'Asia/Shanghai', forceLocale: 'zh-CN', webglSpoof: false, varyHardware: false },
  webrtc: { legacyPolicy: false },
  warmup: { enabled: true }
};

function reply(data) { return { ok: true, data: data }; }

async function api(method, p) {
  const base = String(p || '').split('?')[0];
  const parts = base.split('/').filter(Boolean);
  const aid = parts[0] === 'api' && parts[1] === 'accounts' && parts[2] ? parts[2] : '';
  if (method === 'GET' && base === '/api/config') {
    return reply({ ok: true, config: CONFIG, meta: { chromeMajor: 131, liveSessions: 0, statusLabels: {}, actions: [] } });
  }
  if (method === 'GET' && base === '/api/accounts') {
    return reply({ ok: true, tree: TREE, standalone: [], stats: { total: 2 }, runtime: {}, jobs: [] });
  }
  if (aid && parts[3] === 'profile' && method === 'GET') {
    return reply({ ok: true, email: (FULL[aid] || {}).email || '', path: 'C:/fake/profiles/x', bytes: 1234567, files: 9, exists: true });
  }
  if (aid && parts[3] === 'profile' && method === 'POST') {
    return reply({ ok: true, removed: true, reset: true, freedBytes: 1234567, files: 9, path: 'C:/fake/profiles/x' });
  }
  if (aid && parts.length === 3 && method === 'GET') {
    return reply({ ok: true, account: FULL[aid] || FULL['aaaa0001'], profileBytes: 1234567 });
  }
  if (aid && parts.length === 3 && method === 'PATCH') return reply({ ok: true, account: FULL[aid] || FULL['aaaa0001'] });
  if (method === 'GET' && base === '/api/jobs') return reply({ ok: true, jobs: [], runtime: {} });
  if (method === 'GET' && base === '/api/logs') return reply({ ok: true, logs: [] });
  return reply({ ok: true });
}

contextBridge.exposeInMainWorld('desk', {
  platform: 'win32',
  versions: { electron: 'test', node: 'test', chrome: '131' },
  api,
  status: async () => ({ state: 'running', baseUrl: 'http://127.0.0.1:8903', appRoot: 'C:/fake', uptimeMs: 60000 }),
  tail: async () => [],
  service: async () => ({ ok: true }),
  settings: { get: async () => ({}), set: async () => ({ ok: true }) },
  shell: async () => ({ ok: true }),
  app: async () => ({ ok: true }),
  onLog: () => () => {},
  onState: () => () => {},
  onEvent: () => () => {},
  onGoto: () => () => {}
});
`;

const MAIN_TEMPLATE = `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1500, height: 960, show: false,
    webPreferences: {
      preload: process.env.TEST_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: false
    }
  });
  try {
    win.webContents.on('console-message', (_e, level, message) => {
      process.stdout.write('CONSOLE:' + level + ':' + String(message) + '\\n');
    });
    await win.loadFile(process.env.TEST_HTML);
    const src = fs.readFileSync(process.env.TEST_SCRIPT, 'utf8');
    let out;
    try {
      out = await win.webContents.executeJavaScript(src, true);
    } catch (e) {
      out = { error: String((e && e.message) || e) };
    }
    process.stdout.write('RESULT_JSON:' + JSON.stringify(out) + '\\n');
  } catch (e) {
    process.stdout.write('RESULT_JSON:' + JSON.stringify({ error: String((e && e.message) || e) }) + '\\n');
  }
  setTimeout(() => app.exit(0), 150);
});
`;

function inPageScript() {
  return String.raw`
(async () => {
  const A = [];
  const ok = (name, cond, detail) => A.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 进账号页（触发 loadAccounts → 渲染行）
  const nav = document.querySelector('.nav-item[data-page="accounts"]');
  ok('侧栏有账号页入口', !!nav);
  if (nav) nav.click();
  await sleep(400);

  // 1) setMode 5 个 option 且含 edge
  const mode = document.querySelector('#setMode');
  ok('setMode 存在', !!mode);
  ok('setMode 有 5 个 option', mode && mode.options.length === 5, mode && mode.options.length);
  ok('setMode 含 edge', mode && Array.from(mode.options).some((o) => o.value === 'edge'));

  // 2) 设置页 12 个新 id 都能按 # 查到
  const IDS = ['setAttach','setChallengeWait','setOtpWait','setStepTimeout','setInviteLimit','setProxyCheckUrl','setRequireProxy','setAuthInSidecar','setForceTz','setForceLocale','setWarmupEnabled','setStealth','setProfileBytes'];
  for (const id of IDS) ok('#' + id + ' 可查到', !!document.getElementById(id));

  // 3) 7 组 details，每组 >=2 个输入
  const groups = $$('#page-settings details.grp');
  ok('设置页 7 组 details', groups.length === 7, groups.length);
  for (const g of groups) {
    const n = g.querySelectorAll('input,select').length;
    ok('分组 ' + (g.id || '?') + ' 至少 2 个输入', n >= 2, n + ' 个');
  }

  // 4) 行操作：主按钮 3 个；⋯ 菜单 >=8 项且含四个新动作
  const rows = $$('#tblAccounts tbody tr[data-id]');
  ok('账号行已渲染', rows.length >= 2, rows.length + ' 行');
  for (const role of ['master', 'child']) {
    const tr = rows.find((r) => r.dataset.role === role);
    ok('存在 role=' + role + ' 的行', !!tr);
    if (!tr) continue;
    const acts = tr.querySelector('.acts');
    const btns = acts ? Array.from(acts.querySelectorAll('button')) : [];
    const primary = btns.filter((b) => !b.hasAttribute('data-more'));
    ok(role + ' 行主按钮 = 3', primary.length === 3, primary.map((b) => b.textContent).join(' / '));
    const more = acts && acts.querySelector('button[data-more]');
    ok(role + ' 行有 ⋯ 按钮', !!more);
    if (!more) continue;
    more.click();
    await sleep(80);
    const menu = document.querySelector('#accRowMenu');
    ok(role + ': ⋯ 菜单已打开', !!menu);
    const items = menu ? Array.from(menu.querySelectorAll('button[data-act]')) : [];
    ok(role + ': 菜单项 >= 8', items.length >= 8, items.length + ' 项');
    const texts = items.map((b) => b.textContent.trim());
    const need = ['预热', 'QR降级', '清 profile', '切浏览器'];
    ok(role + ': 菜单含 ' + need.join('/'), need.every((t) => texts.includes(t)), texts.join(' | '));
    const wired = items.every((b) => b.dataset.act && b.dataset.id);
    ok(role + ': 菜单项都带 data-act/data-id', wired);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await sleep(60);
    ok(role + ': Esc 关闭菜单', !document.querySelector('#accRowMenu'));
  }

  // 5) 详情抽屉
  const mrow = rows.find((r) => r.dataset.role === 'master');
  const emailNode = mrow && mrow.querySelector('[data-detail]');
  ok('邮箱可点开详情', !!emailNode);
  if (emailNode) emailNode.click();
  await sleep(400);
  const drawer = document.querySelector('#accDrawer');
  ok('抽屉已打开', !!drawer);
  const dtext = drawer ? drawer.textContent : '';
  ok('抽屉含 UA', dtext.indexOf('UA') >= 0);
  ok('抽屉含 timezone', dtext.indexOf('timezone') >= 0);
  ok('抽屉含 cores', dtext.indexOf('cores') >= 0);
  ok('抽屉含 memory', dtext.indexOf('memory') >= 0);
  ok('抽屉含 profile 大小', /profile 目录[\s\S]*(B|KB|MB)/.test(dtext), (dtext.match(/([\d.]+ (B|KB|MB|GB))/g) || []).join(','));
  ok('抽屉宽 420px', drawer && getComputedStyle(drawer).width.indexOf('420') === 0, drawer && getComputedStyle(drawer).width);
  ok('抽屉有 清 profile 按钮', !!(drawer && drawer.querySelector('[data-drawer-reset]')));
  ok('抽屉有 复制指纹摘要', !!(drawer && drawer.querySelector('[data-drawer-copy]')));
  ok('抽屉有 打开 profile 目录', !!(drawer && drawer.querySelector('[data-drawer-open]')));
  const hist = drawer ? drawer.textContent.indexOf('最近动作') : -1;
  ok('抽屉含 history 区', hist >= 0);
  if (drawer) {
    const close = drawer.querySelector('[data-drawer-close]');
    if (close) close.click();
  }
  await sleep(80);
  ok('抽屉可关闭', !document.querySelector('#accDrawer'));

  // 6) 批量面板：计数随勾选变化
  const cnt = document.querySelector('#bulkCount');
  const before = cnt ? cnt.textContent : '';
  const all = document.querySelector('#btnSelAll');
  if (all) all.click();
  await sleep(120);
  const after = cnt ? cnt.textContent : '';
  ok('批量面板有计数文案', /将作用于 \d+ 个账号/.test(after || before), (before || '') + ' → ' + (after || ''));
  ok('计数随勾选变化', before !== after);
  const limit = document.querySelector('#bulkLimit');
  if (limit) {
    limit.value = '1';
    limit.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await sleep(80);
  ok('数量上限生效（N 收敛到 1）', cnt && /将作用于 1 个账号/.test(cnt.textContent), cnt && cnt.textContent);

  // 7) 概览两项（先断言 #ovStealth，再进设置页看勾选态——设置页的表单是进入页面时才回填的）
  const ovStealth = document.querySelector('#ovStealth');
  ok('概述 #ovStealth 显示指纹注入状态', ovStealth && /指纹注入：(开|关)/.test(ovStealth.textContent), ovStealth && ovStealth.textContent);
  ok('__CASE__ → 概览显示「指纹注入：__EXPECT__」', ovStealth && ovStealth.textContent.indexOf('__EXPECT__') >= 0, ovStealth && ovStealth.textContent);
  const ovMode = document.querySelector('#ovMode');
  ok('#ovMode 用人话显示当前模式', ovMode && ovMode.textContent.indexOf('Edge') >= 0, ovMode && ovMode.textContent);

  const navS = document.querySelector('.nav-item[data-page="settings"]');
  if (navS) navS.click();
  await sleep(500);
  const stealthBox = document.querySelector('#setStealth');
  ok('设置页已打开（7 组 details 可见）', document.querySelectorAll('#page-settings details.grp').length === 7);
  ok('__CASE__ → setStealth 勾选态 = __EXPECT_BOOL__', stealthBox && stealthBox.checked === __EXPECT_BOOL__, stealthBox && String(stealthBox.checked));

  return A;
})()
`;
}

function resolveElectron() {
  const exe = path.join(DESK, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (fs.existsSync(exe)) return exe;
  try {
    const p = createRequireElectron();
    if (p) return p;
  } catch {
    /* ignore */
  }
  return '';
}

function createRequireElectron() {
  // electron 包的 index.js 在纯 Node 下 require 出来就是可执行文件路径
  const idx = path.join(DESK, 'node_modules', 'electron', 'index.js');
  if (!fs.existsSync(idx)) return '';
  const text = fs.readFileSync(idx, 'utf8');
  const m = /module\.exports\s*=\s*([\s\S]*)/.exec(text);
  void m;
  // 直接读 path.txt 更稳（electron 包的约定）
  const pt = path.join(DESK, 'node_modules', 'electron', 'path.txt');
  if (fs.existsSync(pt)) {
    const name = fs.readFileSync(pt, 'utf8').trim();
    const full = path.join(DESK, 'node_modules', 'electron', 'dist', name);
    if (fs.existsSync(full)) return full;
  }
  return '';
}

async function runUiOnce({ stealthRaw, expectText, expectBool }) {
  const electron = resolveElectron();
  if (!electron) {
    console.log('FAIL  --ui: 找不到 Electron 可执行文件（gugugaga-desktop/node_modules/electron）');
    failures.push('Electron 缺失');
    return false;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-client-ui-'));
  const mainPath = path.join(tmp, 'main.cjs');
  const preloadPath = path.join(tmp, 'preload.cjs');
  const scriptPath = path.join(tmp, 'page-test.js');
  fs.writeFileSync(mainPath, MAIN_TEMPLATE, 'utf8');
  fs.writeFileSync(preloadPath, FIXTURE_PRELOAD, 'utf8');
  const pageSrc = inPageScript()
    .replace(/__CASE__/g, `stealth=${stealthRaw}`)
    .replace(/__EXPECT_BOOL__/g, String(expectBool))
    .replace(/__EXPECT__/g, expectText);
  fs.writeFileSync(scriptPath, pageSrc, 'utf8');

  const env = Object.assign({}, process.env, {
    TEST_HTML: path.join(DESK, 'renderer', 'index.html'),
    TEST_PRELOAD: preloadPath,
    TEST_SCRIPT: scriptPath,
    TEST_STEALTH: stealthRaw,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
  });
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(electron, [mainPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (b) => {
    stdout += String(b);
  });
  child.stderr.on('data', (b) => {
    stderr += String(b);
  });

  const done = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ timeout: true });
    }, 90_000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve({ timeout: false });
    });
  });

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }

  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT_JSON:'));
  if (!line) {
    console.log(`FAIL  --ui[${stealthRaw}]: Electron 没有回结果${done.timeout ? '（超时）' : ''}`);
    if (stderr.trim()) console.log(stderr.trim().split(/\r?\n/).slice(-8).join('\n'));
    failures.push('Electron 无结果');
    return false;
  }
  let payload;
  try {
    payload = JSON.parse(line.slice('RESULT_JSON:'.length));
  } catch (e) {
    console.log(`FAIL  --ui[${stealthRaw}]: 结果不是 JSON：${e.message}`);
    failures.push('Electron 结果解析失败');
    return false;
  }
  if (payload && payload.error) {
    console.log(`FAIL  --ui[${stealthRaw}]: 页面脚本报错：${payload.error}`);
    failures.push('页面脚本错误');
    return false;
  }
  for (const a of payload || []) ok(`[ui:stealth=${stealthRaw}] ${a.name}`, a.ok, a.detail);

  const consoleLines = stdout.split(/\r?\n/).filter((l) => l.startsWith('CONSOLE:'));
  if ((payload || []).some((a) => !a.ok) && consoleLines.length) {
    console.log('--- 页面 console（末尾 20 条）---');
    for (const l of consoleLines.slice(-20)) console.log(l);
  }
  return true;
}

if (process.argv.includes('--ui')) {
  console.log('--- Electron 真实 DOM（隐藏窗口 + 桩 preload）---');
  // 两个场景都要过：显式 stealth.enabled=false（显示关），以及 stealth 键缺失（缺省即显示开）
  await runUiOnce({ stealthRaw: 'false', expectText: '关', expectBool: false });
  await runUiOnce({ stealthRaw: 'null', expectText: '开', expectBool: true });
}

/* ==================================================================== *
 * 结论
 * ==================================================================== */
const total = pass + failures.length;
console.log('');
console.log(`结果：${pass}/${total} PASS`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
