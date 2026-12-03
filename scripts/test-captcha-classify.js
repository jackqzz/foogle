#!/usr/bin/env node
/**
 * classify() 的 captcha / blocked 判定顺序自检（纯静态 + 源码提取运行，不联网、不起浏览器）。
 *
 * 背景（2026-12 现场证据，真实登录 22:37:24 抓到的 DOM）：
 *   URL : https://accounts.google.com/v3/signin/rejected?…&idnf=<mail>&rhlk=le&rrk=46
 *   页面: input#ca / aria-label="输入您听到或看到的文字" + 音频挑战按钮 + 下一步
 *   → 这是**验证码挑战页**，不是封禁页。旧 classify() 把 URL 判断排在内容判断之前，
 *     直接返回 blocked，日志打「密码步骤前被拦下: blocked」，把可人工通过的页面判死。
 *
 * 本脚本守三件事：
 *   1) captcha 判定必须排在 rejected|blocked 判定之前（按源码 index 比较）；
 *   2) NEEDLE.captchaPage / CAPTCHA_SELECTORS 里的判据不能被人手删掉；
 *   3) 现场那段 DOM + rejected URL 喂进 classify() 必须得到 captcha，而不是 blocked；
 *      反向：没有 captcha 特征的 rejected 页仍然是 blocked（不能把真拦截洗白）。
 *
 * 输入只有只读文件：
 *   - src/google/login.js（NEEDLE 字面量、parseUrl / classify 源码、调用点与等待逻辑）
 *   - src/config.js（DEFAULTS.login.challengeWaitMs 默认值）
 *
 * 用法：node scripts/test-captcha-classify.js
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const LOGIN_JS = path.resolve('src/google/login.js');
const CONFIG_JS = path.resolve('src/config.js');

const src = fs.readFileSync(LOGIN_JS, 'utf8');
const cfgSrc = fs.readFileSync(CONFIG_JS, 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`\x1b[32m[PASS]\x1b[0m ${name}`);
  } catch (e) {
    fail++;
    console.log(`\x1b[31m[FAIL]\x1b[0m ${name} -> ${e.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * 0) 从源码里抠出对象字面量 / 函数声明（同 test-login-selectors.js 的做法，
 *    不 import src/*.js —— 那些模块顶层有副作用）
 * ------------------------------------------------------------------ */

function extractBraced(text, marker) {
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `找不到标记: ${marker}`);
  const open = text.indexOf('{', start);
  assert.ok(open >= 0, `${marker} 后没有 {`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 的花括号未闭合`);
}

function extractFn(text, name) {
  const re = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(text);
  assert.ok(m, `找不到函数声明: ${name}`);
  const fnStart = text.indexOf('function', m.index);
  const open = text.indexOf('{', fnStart);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(fnStart, i + 1);
    }
  }
  throw new Error(`函数 ${name} 花括号未闭合`);
}

const NEEDLE_LITERAL = extractBraced(src, 'const NEEDLE = ');
const CLASSIFY_SRC = extractFn(src, 'classify');

/**
 * 抠出数组字面量。CAPTCHA_SELECTORS 里带 `[aria-label*="hear" i]` 这种含 `]` 的字符串，
 * 所以必须跟单/双/反引号状态，不能裸数括号。
 */
function extractArrayLiteral(text, marker) {
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `找不到标记: ${marker}`);
  const open = text.indexOf('[', start);
  assert.ok(open >= 0, `${marker} 后没有 [`);
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 的方括号未闭合`);
}

const SEL_LITERAL = extractArrayLiteral(src, 'const CAPTCHA_SELECTORS = ');

/** parseUrl + NEEDLE + classify 的运行时（isQrChallengeUrl 用桩，顺序测试不涉及二维码分支） */
const RUNTIME = new Function(`
${extractFn(src, 'parseUrl')}
const NEEDLE = ${NEEDLE_LITERAL};
const isQrChallengeUrl = () => false;
${CLASSIFY_SRC}
return { classify, NEEDLE };
`)();

const NEEDLE = RUNTIME.NEEDLE;
const CAPTCHA_SELECTORS = new Function(`return ${SEL_LITERAL};`)();

/** src/config.js 的 DEFAULTS 字面量（纯对象字面量，可直接求值，不 import 业务模块） */
let DEFAULTS = null;
try {
  DEFAULTS = new Function(`return ${extractBraced(cfgSrc, 'const DEFAULTS = ')};`)();
} catch (e) {
  DEFAULTS = { __error: e.message };
}

/* ------------------------------------------------------------------ *
 * 1) 现场证据：URL + DOM 文本（真实登录 22:37:24 抓到的片段）
 * ------------------------------------------------------------------ */

const LIVE_URL =
  'https://accounts.google.com/v3/signin/rejected?authuser=0&continue=https%3A%2F%2Fmyaccount.google.com%2F&dsh=S1234567&flowEntry=ServiceLogin&flowName=GlifWebSignIn&idnf=demo.three%40gmail.com&rhlk=le&rrk=46';

/** 现场 DOM 的可见文案（innerText 视角：aria-label 不在其中，靠 domHint 补） */
const LIVE_TEXT = '访客模式 下一步 详细了解如何使用访客模式';

/** 现场 DOM 的选择器特征（captchaDomHints() 探到后拼进待匹配文本） */
const LIVE_DOM_HINT = 'input#ca | aria-label="输入您听到或看到的文字" | input[name="ca"] | audio challenge';

console.log('\n=== 现场证据复现（2026-12 真实登录 rejected 页） ===');
console.log(`URL      : ${LIVE_URL.slice(0, 96)}…`);
console.log(`innerText: ${LIVE_TEXT}`);
console.log(`domHint  : ${LIVE_DOM_HINT}`);

/* ------------------------------------------------------------------ *
 * 2) 动态断言（源码提取 → 真跑 classify）
 * ------------------------------------------------------------------ */

console.log('\n=== classify() 行为断言 ===');

check('现场 DOM：rejected URL + captcha 关键字/选择器 → captcha（不是 blocked）', () => {
  const got = RUNTIME.classify(LIVE_URL, LIVE_TEXT, LIVE_DOM_HINT);
  assert.ok(got, 'classify 返回 null');
  assert.strictEqual(got.state, 'captcha', `实际判成 ${got.state}（本次要修的正是这个错判）`);
});

check('现场 DOM：只给选择器级提示（{captcha:true}，正文什么判据都没有）也判 captcha', () => {
  const got = RUNTIME.classify(LIVE_URL, LIVE_TEXT, { captcha: true });
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('现场 aria-label 文案直接出现在文本里（innerText 兜底）→ captcha', () => {
  const got = RUNTIME.classify(LIVE_URL, `输入您听到或看到的文字 ${LIVE_TEXT}`);
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('反向：rejected URL 但完全没有 captcha 特征 → 仍然是 blocked（真拦截不能被洗成 captcha）', () => {
  const got = RUNTIME.classify(LIVE_URL, '此浏览器或应用可能不安全 无法让您登录');
  assert.strictEqual(got?.state, 'blocked', `实际判成 ${got?.state}`);
});

check('反向：页面同时有「不安全」文案和 captcha 关键字（URL 不是 rejected）→ captcha（内容级也先于 blocked）', () => {
  const got = RUNTIME.classify(
    'https://accounts.google.com/v3/signin/challenge/recaptcha?flowName=GlifWebSignIn',
    `此浏览器或应用可能不安全 Enter the text you hear or see`
  );
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('回归：myaccount 仍是 logged_in，营销页仍是 logged_out（本次改动没动这两条）', () => {
  assert.strictEqual(RUNTIME.classify('https://myaccount.google.com/', '').state, 'logged_in');
  assert.strictEqual(RUNTIME.classify('https://www.google.com/account/about/?hl=zh-CN', '').state, 'logged_out');
});

/* ------------------------------------------------------------------ *
 * 2b) Verify-it's-you 人机墙（2026-12-03 用户规则 + hadjia/samia 实证）
 *     URL /challenge/recaptcha = 确定性 captcha；
 *     文本 verify-you + 无密码框 + 已渲染 = captcha（复合判据）
 * ------------------------------------------------------------------ */

console.log('\n=== Verify-it\'s-you 人机墙判据（用户规则） ===');

const RECAPTCHA_URL = 'https://accounts.google.com/v3/signin/challenge/recaptcha?TL=AAx&flowName=GlifWebSignIn';
const VERIFY_YOU_TEXT = 'Verify it’s you To help keep your account safe, Google wants to make sure it’s really you 下一步';

check('recaptcha URL：正文为空也判 captcha（URL 确定性，不等渲染）', () => {
  const got = RUNTIME.classify(RECAPTCHA_URL, '');
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('verify-you + 无密码框 + 已渲染 → captcha（人机墙实证形态）', () => {
  const got = RUNTIME.classify(RECAPTCHA_URL, VERIFY_YOU_TEXT, { noPassword: true, rendered: true, text: '', captcha: false });
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('verify-you + confirmidentifier 路径（非 recaptcha URL）也判 captcha——复合判据不限路径', () => {
  const got = RUNTIME.classify('https://accounts.google.com/v3/signin/confirmidentifier?authuser=0', VERIFY_YOU_TEXT, { noPassword: true, rendered: true, text: '', captcha: false });
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

check('守卫1：verify-you 但有可见密码框 → 不判 captcha（重验证密码页放行）', () => {
  const got = RUNTIME.classify('https://accounts.google.com/v3/signin/confirmidentifier?authuser=0', VERIFY_YOU_TEXT, { noPassword: false, rendered: true, text: '', captcha: false });
  assert.notStrictEqual(got?.state, 'captcha', `误判成 captcha（有密码框被冤枉）`);
});

check('守卫2：verify-you 但页面未渲染（Loading 相位，非确定性路径）→ 不判 captcha', () => {
  /* 注意必须用 confirmidentifier 这类非确定性路径——recaptcha URL 本身就是铁证，
     URL 规则不需要等渲染（Loading 期的 recaptcha 墙也是真墙），rendered 守卫只护文本复合判据 */
  const got = RUNTIME.classify('https://accounts.google.com/v3/signin/confirmidentifier?authuser=0', `Loading ${VERIFY_YOU_TEXT}`, { noPassword: true, rendered: false, text: '', captcha: false });
  assert.notStrictEqual(got?.state, 'captcha', `误判成 captcha（Loading 期被冤枉）`);
});

check('守卫3：verify-you 但 domHint 是旧字符串形态（无结构信息）→ 不判 captcha', () => {
  const got = RUNTIME.classify('https://accounts.google.com/v3/signin/confirmidentifier?authuser=0', VERIFY_YOU_TEXT, '');
  assert.notStrictEqual(got?.state, 'captcha', `误判成 captcha（信息不足不应判死）`);
});

check('中文版：验证是您本人 + 无密码框 + 已渲染 → captcha', () => {
  const got = RUNTIME.classify(RECAPTCHA_URL, '验证是您本人 为了帮助保护您的账号安全', { noPassword: true, rendered: true, text: '', captcha: false });
  assert.strictEqual(got?.state, 'captcha', `实际判成 ${got?.state}`);
});

/* ------------------------------------------------------------------ *
 * 3) 静态断言（源码口径）
 * ------------------------------------------------------------------ */

console.log('\n=== 源码静态断言 ===');

const idxCaptchaGate = CLASSIFY_SRC.indexOf("if (rejectedUrl && captchaSignal) return { state: 'captcha' };");
const idxUrlBlocked = CLASSIFY_SRC.indexOf("if (rejectedUrl) return { state: 'blocked' };");
const idxFirstCaptcha = CLASSIFY_SRC.indexOf("state: 'captcha'");
const idxFirstBlocked = CLASSIFY_SRC.indexOf("state: 'blocked'");

check('classify() 里 captcha 判定在 URL rejected|blocked 判定之前（index 比较）', () => {
  assert.ok(idxCaptchaGate >= 0, '找不到 captcha 闸门: if (rejectedUrl && captchaSignal) …');
  assert.ok(idxUrlBlocked >= 0, '找不到纯 URL blocked 返回: if (rejectedUrl) return { state: \'blocked\' }');
  assert.ok(
    idxCaptchaGate < idxUrlBlocked,
    `顺序反了：captcha@${idxCaptchaGate} 应小于 blocked@${idxUrlBlocked}（旧 bug 就是这里）`
  );
  assert.ok(idxFirstCaptcha >= 0 && idxFirstBlocked >= 0, '两个状态都没出现在 classify() 里');
  assert.ok(
    idxFirstCaptcha < idxFirstBlocked,
    `classify() 首个 captcha@${idxFirstCaptcha} 必须早于首个 blocked@${idxFirstBlocked}`
  );
  assert.ok(/rejected\|blocked/.test(CLASSIFY_SRC), 'classify() 里找不到 rejected|blocked 正则');
});

check('NEEDLE.captchaPage 含中文现场判据（输入您听到或看到的文字 / 听到或看到 / 输入您听到的数字 / 认真倾听）', () => {
  const needles = NEEDLE.captchaPage;
  assert.ok(Array.isArray(needles) && needles.length >= 4, 'captchaPage 不存在或太短');
  for (const n of ['输入您听到或看到的文字', '听到或看到', '输入您听到的数字', '认真倾听']) {
    assert.ok(needles.includes(n), `captchaPage 缺: ${n}`);
  }
});

check('NEEDLE.captchaPage 含英文判据（Enter the text you hear or see / audio challenge）', () => {
  const needles = NEEDLE.captchaPage;
  for (const n of ['Enter the text you hear or see', 'Type the text you hear or see', 'audio challenge']) {
    assert.ok(needles.includes(n), `captchaPage 缺: ${n}`);
  }
});

check('选择器级判据 CAPTCHA_SELECTORS 含 input#ca / input[name="ca"] / aria-label 听到·hear', () => {
  assert.ok(CAPTCHA_SELECTORS.includes('input#ca'), `实际: ${CAPTCHA_SELECTORS.join(' | ')}`);
  assert.ok(CAPTCHA_SELECTORS.includes('input[name="ca"]'), `实际: ${CAPTCHA_SELECTORS.join(' | ')}`);
  assert.ok(CAPTCHA_SELECTORS.some((s) => s.includes('听到')), '缺中文 aria-label 判据');
  assert.ok(CAPTCHA_SELECTORS.some((s) => /hear/i.test(s)), '缺英文 aria-label 判据');
  // 选择器原文也要能被 classify 的 needl 命中（captchaDomHints 把选择器原文拼进文本）
  for (const sel of CAPTCHA_SELECTORS) {
    assert.ok(
      NEEDLE.captchaPage.includes(sel),
      `选择器 ${sel} 没有对应的 needle，DOM 探测命中也不会被判出来`
    );
  }
});

check('classify() 接受第三个参数 domHint（aria-label / id 不在 innerText 里）', () => {
  assert.ok(/function\s+classify\s*\(\s*rawUrl\s*,\s*text\s*,\s*domHint\s*\)/.test(src), 'classify 签名没有 domHint');
  assert.ok(src.includes('async function captchaDomHints('), '缺 captchaDomHints() DOM 探测');
  assert.ok(src.includes('async function classifyPage('), '缺 classifyPage() 统一取正文 + DOM 探测');
  const pageCalls = (src.match(/classifyPage\(/g) || []).length;
  assert.ok(pageCalls >= 4, `classifyPage 只有 ${pageCalls} 处（定义 1 处 + 调用应 ≥3）`);
  assert.ok(!/classify\(page\.url\(\),\s*text\)/.test(src), '仍有裸 classify(page.url(), text) 调用点没接 DOM 探测');
});

check('等待逻辑：captcha 与 needs_verification 共用 waitForHumanChallenge（窗口保留 + 日志文案）', () => {
  assert.ok(src.includes('async function waitForHumanChallenge('), '缺 waitForHumanChallenge()');
  const uses = (src.match(/waitForHumanChallenge\(page, account, cfg/g) || []).length;
  assert.ok(uses >= 3, `waitForHumanChallenge 调用点只有 ${uses} 处（密码前 / 结果轮询 captcha / needs_verification 应 3 处）`);
  assert.ok(src.includes('需要人工过验证码（窗口已保留）'), '缺 captcha 专用日志文案');
  assert.ok(/const waitMs = Number\(cfg\?\.challengeWaitMs \|\| 0\);/.test(src), '缺 challengeWaitMs 读取');
  assert.ok(/if \(!\(waitMs > 0\)\)/.test(src), '缺 challengeWaitMs = 0 时不等待的短路分支');
});

check('config DEFAULTS.login.challengeWaitMs === 300000（5 分钟）', () => {
  assert.ok(DEFAULTS && !DEFAULTS.__error, `DEFAULTS 字面量无法求值: ${DEFAULTS?.__error || 'null'}`);
  assert.ok(DEFAULTS.login, 'DEFAULTS.login 不存在');
  assert.strictEqual(DEFAULTS.login.challengeWaitMs, 300000, `实际 ${DEFAULTS.login.challengeWaitMs}`);
});

/* ------------------------------------------------------------------ *
 * 4) 汇总
 * ------------------------------------------------------------------ */

// 运行时生效值提示：config.json = deepMerge(DEFAULTS, settings.json)，settings.json 会覆盖同名键，
// 所以「默认值对了」不等于「跑起来是 300000」——这里把覆盖情况点出来（不算失败项）。
const settingsPath = path.resolve('config/settings.json');
const DEFAULT_WAIT = DEFAULTS?.login?.challengeWaitMs;
let effectiveLine = 'config/settings.json 不存在 → 运行时生效值即 DEFAULTS';
try {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const override = settings?.login?.challengeWaitMs;
  if (override === undefined) {
    effectiveLine = `settings.json 未覆盖 login.challengeWaitMs → 运行时生效值 = ${DEFAULT_WAIT}`;
  } else if (override === DEFAULT_WAIT) {
    effectiveLine = `settings.json 也写了 login.challengeWaitMs=${override}（与 DEFAULTS 一致）→ 运行时生效值 = ${override}`;
  } else {
    effectiveLine = `⚠ settings.json 覆盖 login.challengeWaitMs=${override}，与 DEFAULTS(${DEFAULT_WAIT}) 不一致 → 运行时生效值变成 ${override}`;
  }
} catch {
  /* 读不到就当没覆盖 */
}
console.log(`\n\x1b[33m[NOTE]\x1b[0m ${effectiveLine}`);

/* 可见性门禁契约（mohlkescharmann 误判死实证）：
   v3 登录 SPA 把 captcha 输入/audio/密码框预渲染在同一 DOM 靠显隐切换，
   captchaDomHints 纯存在性探测 = 每个账号必误判死。源码必须含可见性检查 */
check('captchaDomHints 必须做可见性检查（getClientRects + 祖先链显隐）', () => {
  const fnStart = src.indexOf('async function captchaDomHints');
  assert.ok(fnStart >= 0, 'captchaDomHints 不存在');
  const body = src.slice(fnStart, fnStart + 2600);
  assert.ok(body.includes('getClientRects'), '缺 getClientRects 渲染框检查');
  assert.ok(body.includes('display') && body.includes('visibility'), '缺祖先链 display/visibility 检查');
  assert.ok(body.includes('querySelectorAll'), '必须遍历全部匹配（first-match 可能是隐藏的那个）');
});

const total = pass + fail;
console.log(`\n通过 ${pass}/${total}`);
process.exit(fail ? 1 : 0);
