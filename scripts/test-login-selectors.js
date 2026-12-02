#!/usr/bin/env node
/**
 * src/google/login.js 选择器静态自检。
 *
 * 纯静态：不联网、不起浏览器、不读不写 data/db.json。
 * 输入只有两类只读文件：
 *   - src/google/login.js 源码文本（SEL 字面量 + 注释 + isLoginPageUrl / stepNextCandidates 源码）
 *   - docs/google-dom/signin-v2-identifier.{json,html}（2026-12 实测 /v3/signin/identifier 快照）
 *
 * 依据：docs/GOOGLE-SELECTORS.md（29 条候选逐条实测，HIT 复核 18/18）
 *   json  = 控件清单 + visible 标志（浏览器侧计算）
 *   html  = 真实属性（aria-hidden / autocomplete / jsname / name / value）
 *
 * 用法：node scripts/test-login-selectors.js
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const LOGIN_JS = path.resolve('src/google/login.js');
const DOM_JSON = path.resolve('docs/google-dom/signin-v2-identifier.json');
const DOM_HTML = path.resolve('docs/google-dom/signin-v2-identifier.html');

/* 启动参数静态契约：两个模式的 args 构造处都必须禁扩展 */
const SIDECAR_JS = path.resolve('src/sidecar.js');
const BROWSER_JS = path.resolve('src/browser.js');
const sidecarSrc = fs.readFileSync(SIDECAR_JS, 'utf8');
const browserSrc = fs.readFileSync(BROWSER_JS, 'utf8');

const src = fs.readFileSync(LOGIN_JS, 'utf8');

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
 * 1) 从源码里把 SEL 对象字面量抠出来求值（只有字符串数组，无副作用）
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

const SEL_LITERAL = extractBraced(src, 'const SEL = ');
const SEL = new Function(`return ${SEL_LITERAL}`)();

/** 抠出一个 function 声明（含匹配到闭合花括号），返回去掉 export 的源码 */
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

const LOGIN_RE_SRC = /export const LOGIN_SIGNIN_PATH_RE = (.+);/.exec(src)?.[1];
assert.ok(LOGIN_RE_SRC, '找不到 LOGIN_SIGNIN_PATH_RE 定义');
const LEGACY_RE_SRC = /const LEGACY_SIGNIN_PATH_RE = (.+);/.exec(src)?.[1];
assert.ok(LEGACY_RE_SRC, '找不到 LEGACY_SIGNIN_PATH_RE 定义');

/** 用源码原文拼出 isLoginPageUrl / stepNextCandidates 的运行时，行为与模块内一致（不 import，避免拉起依赖） */
const RUNTIME = new Function(`
${extractFn(src, 'parseUrl')}
const LOGIN_SIGNIN_PATH_RE = ${LOGIN_RE_SRC};
const LEGACY_SIGNIN_PATH_RE = ${LEGACY_RE_SRC};
${extractFn(src, 'isLoginPageUrl')}
${extractFn(src, 'stepNextCandidates')}
return { isLoginPageUrl, stepNextCandidates };
`)();

/* ------------------------------------------------------------------ *
 * 2) 真实快照 → 元素表 + 迷你选择器引擎
 *    只支持本文件用到的语法：tag、#id、[attr] / [attr="v"] / [attr*="v" i]、
 *    :not([attr="v"])、:has-text("x")、后代（骨架是扁平的，祖先只按「存在」近似）
 * ------------------------------------------------------------------ */

const domJson = JSON.parse(fs.readFileSync(DOM_JSON, 'utf8'));
const domHtml = fs.readFileSync(DOM_HTML, 'utf8');
const PAGE_URL = domJson.url || domJson.finalUrl;

function parseAttrs(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/([\w:-]+)(?:\s*=\s*"([^"]*)")?/g)) {
    if (m[1]) attrs[m[1]] = m[2] === undefined ? '' : m[2];
  }
  return attrs;
}

function visibleFor(tag, attrs) {
  if (tag === 'button') return Boolean(domJson.buttons.find((b) => b.id === attrs.id)?.visible);
  const rec =
    domJson.inputs.find((i) => attrs.id && i.id === attrs.id) ||
    domJson.inputs.find((i) => !attrs.id && i.name === attrs.name && i.type === attrs.type);
  return Boolean(rec?.visible);
}

function textFor(tag, attrs) {
  if (tag !== 'button') return '';
  return domJson.buttons.find((b) => b.id === attrs.id)?.text || '';
}

const ELEMENTS = [];
for (const m of domHtml.matchAll(/<(input|button)\b([^>]*)>/g)) {
  const tag = m[1];
  const attrs = parseAttrs(m[2]);
  ELEMENTS.push({ tag, attrs, visible: visibleFor(tag, attrs), text: textFor(tag, attrs) });
}

function splitDescendant(sel) {
  const parts = [];
  let buf = '';
  let depth = 0;
  let quote = false;
  for (const ch of sel) {
    if (ch === '"') quote = !quote;
    if (!quote) {
      if (ch === '[' || ch === '(') depth++;
      if (ch === ']' || ch === ')') depth--;
      if (ch === ' ' && depth === 0) {
        if (buf) parts.push(buf);
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (buf) parts.push(buf);
  return parts;
}

function parseCompound(part) {
  const preds = [];
  let rest = part;
  const tagM = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tagM) {
    const t = tagM[1];
    preds.push((el) => el.tag === t);
    rest = rest.slice(t.length);
  }
  while (rest.length) {
    if (rest[0] === '#') {
      const m = /^#([\w-]+)/.exec(rest);
      assert.ok(m, `无法解析 id 片段: ${rest}`);
      const id = m[1];
      preds.push((el) => el.attrs.id === id);
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const close = rest.indexOf(']');
      const inner = rest.slice(1, close).trim();
      const am = /^([\w:-]+)\s*(\*=|~=|=)\s*"([^"]*)"\s*(i)?$/.exec(inner);
      assert.ok(am, `无法解析属性选择器: [${inner}]`);
      const [, attr, op, val, ciFlag] = am;
      const want = ciFlag ? val.toLowerCase() : val;
      preds.push((el) => {
        const have = el.attrs[attr];
        if (have === undefined) return false;
        const h = ciFlag ? have.toLowerCase() : have;
        if (op === '=') return h === want;
        if (op === '*=') return h.includes(want);
        return h.split(/\s+/).includes(want);
      });
      rest = rest.slice(close + 1);
    } else if (rest.startsWith(':not(')) {
      const m = /^:not\(\[([\w:-]+)\s*=\s*"([^"]*)"\]\)/.exec(rest);
      assert.ok(m, `不支持的 :not 形态: ${rest}`);
      const [, attr, val] = m;
      preds.push((el) => el.attrs[attr] !== val);
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(':has-text(')) {
      const m = /^:has-text\("([^"]*)"\)/.exec(rest);
      assert.ok(m, `不支持的 :has-text 形态: ${rest}`);
      const needle = m[1].toLowerCase();
      preds.push((el) => String(el.text || '').toLowerCase().includes(needle));
      rest = rest.slice(m[0].length);
    } else {
      throw new Error(`无法解析的选择器片段: ${rest}（来自 ${part}）`);
    }
  }
  return (el) => preds.every((p) => p(el));
}

/** 容器元素：骨架只保留 input/button，所以后代复合选择器（`#password input[...]`、`#identifierNext button`）
 *  一律按 0 命中处理 —— 与实测 selResults 一致（两者都是 0）。 */
const CONTAINERS = ELEMENTS.filter((el) => el.tag !== 'input' && el.tag !== 'button');

/** 返回命中元素数组（祖先/后代在扁平骨架上按 CONTAINERS 近似） */
function queryAll(sel) {
  const parts = splitDescendant(sel);
  const last = parseCompound(parts[parts.length - 1]);
  const ancestors = parts.slice(0, -1).map(parseCompound);
  return ELEMENTS.filter((el) => last(el) && ancestors.every((p) => CONTAINERS.some(p)));
}

function describeEl(el) {
  const a = el.attrs;
  const bits = [el.tag, a.id && `id=${a.id}`, a.name && `name=${a.name}`, a.type && `type=${a.type}`, el.visible ? 'vis' : 'hidden'];
  return bits.filter(Boolean).join(' ');
}

/* ------------------------------------------------------------------ *
 * 3) 先打印真实快照上的逐条命中（本次验收的硬性证据）
 * ------------------------------------------------------------------ */

console.log(`\n=== 真实快照: ${path.basename(DOM_JSON)} ===`);
console.log(`URL: ${String(PAGE_URL).slice(0, 120)}`);
console.log(`元素（skeleton 解析）: ${ELEMENTS.length} 个，其中可见 ${ELEMENTS.filter((e) => e.visible).length} 个\n`);

const TABLE = [];
for (const [group, list] of Object.entries(SEL)) {
  for (let i = 0; i < list.length; i++) {
    const sel = list[i];
    const hits = queryAll(sel);
    TABLE.push({ group, idx: i, sel, hits });
    const mark = hits.length === 0 ? 'MISS' : hits.some((h) => h.visible) ? 'HIT ' : 'HIDDEN';
    const detail = hits.map(describeEl).join(' | ') || '—';
    console.log(`  ${mark} ${group}[${i}] ${sel}\n         -> ${detail}`);
  }
}

/* ------------------------------------------------------------------ *
 * 4) 静态断言（源码口径）
 * ------------------------------------------------------------------ */

console.log('\n=== 源码静态断言 ===');

check('passwordInput[0] 保留 :not([aria-hidden="true"]) 诱饵排除', () => {
  assert.ok(SEL.passwordInput[0].includes(':not([aria-hidden="true"])'), `实际: ${SEL.passwordInput[0]}`);
});

check('裸 input[type="password"] 仍排在 passwordInput 最后一位（不许提前到诱饵前面）', () => {
  const bare = SEL.passwordInput.findIndex((s) => s === 'input[type="password"]');
  assert.strictEqual(bare, SEL.passwordInput.length - 1, `位置 ${bare} / 共 ${SEL.passwordInput.length}`);
});

check('emailInput[0] === input[autocomplete="username"]', () => {
  assert.strictEqual(SEL.emailInput[0], 'input[autocomplete="username"]');
});

check('emailInput 已删除 0 命中的 input[type="email"]', () => {
  assert.ok(!SEL.emailInput.some((s) => s.includes('type="email"')), SEL.emailInput.join(' | '));
});

check('emailNext[0] === #identifierNext 且不含 X button 形态', () => {
  assert.strictEqual(SEL.emailNext[0], '#identifierNext');
  assert.ok(!SEL.emailNext.some((s) => s === '#identifierNext button'), SEL.emailNext.join(' | '));
});

check('passwordNext 不含 button:has-text("下一步")（误命中 identifierNext）', () => {
  assert.ok(!SEL.passwordNext.some((s) => s.includes('has-text("下一步")')), SEL.passwordNext.join(' | '));
  assert.ok(SEL.passwordNext.some((s) => s.startsWith('#passwordNext')), '缺 #passwordNext');
});

check('totpNext 不含 button:has-text("下一步")（误命中 identifierNext）', () => {
  assert.ok(!SEL.totpNext.some((s) => s.includes('has-text("下一步")')), SEL.totpNext.join(' | '));
  assert.ok(SEL.totpNext.some((s) => s.startsWith('#totpNext')), '缺 #totpNext');
});

check('全文不再出现 button:has-text("Next")（zh-CN 下恒死候选）', () => {
  assert.ok(!src.includes('button:has-text("Next")'), '仍然残留英文文案候选');
});

check('accountTile 组已删除，且注释写明 v3 无账号选择页', () => {
  assert.ok(!('accountTile' in SEL), 'SEL 里仍有 accountTile');
  assert.ok(/accountTile|accountchooser/.test(src), '注释里没留下删除理由');
  assert.ok(/账号选择页/.test(src), '注释里没写「账号选择页」');
});

check('SEL 每组候选 ≥2 且为非空字符串', () => {
  for (const [group, list] of Object.entries(SEL)) {
    assert.ok(Array.isArray(list) && list.length >= 2, `${group} 只有 ${list.length} 条`);
    for (const s of list) {
      assert.ok(typeof s === 'string' && s.trim().length > 0, `${group} 有空候选`);
    }
  }
});

check('totpInput ≥4 条且带 UNVERIFIABLE 注释（需登录后才能验证）', () => {
  assert.ok(SEL.totpInput.length >= 4, `只有 ${SEL.totpInput.length} 条`);
  assert.ok(/UNVERIFIABLE/.test(src), '缺 UNVERIFIABLE 标注');
});

check('登录页兼容正则 /(?:v3\\/)?signin\\/identifier/ 存在且 isLoginPageUrl 被实际调用', () => {
  assert.ok(src.includes('/(?:v3\\/)?signin\\/identifier/'), '找不到 v2/v3 兼容正则');
  const calls = (src.match(/isLoginPageUrl\(/g) || []).length;
  assert.ok(calls >= 2, `isLoginPageUrl 只有 ${calls} 次出现（定义 + 调用应 ≥2）`);
  assert.ok(RUNTIME.isLoginPageUrl(PAGE_URL), `真实 URL 未被判定为登录页: ${PAGE_URL}`);
  assert.ok(RUNTIME.isLoginPageUrl('https://accounts.google.com/signin/v2/identifier?hl=zh-CN'), '老式 v2 形态未被兼容');
  assert.ok(RUNTIME.isLoginPageUrl('https://accounts.google.com/signin/identifier?hl=zh-CN'), '无版本段形态未被兼容');
  assert.ok(!RUNTIME.isLoginPageUrl('https://accounts.google.com/v3/signin/challenge/pwd'), '密码页被误判成 identifier 页');
  assert.ok(!RUNTIME.isLoginPageUrl('https://www.google.com/account/about/?hl=zh-CN'), '营销页被误判成登录页');
});

check('注释写明 v3/signin/identifier 与 WebLiteSignIn（防后人改回 v2）', () => {
  assert.ok(src.includes('v3/signin/identifier'), '缺 v3 路径说明');
  assert.ok(src.includes('WebLiteSignIn'), '缺 WebLiteSignIn 说明');
});

check('classify() 把 www.google.com/account/about 判成 logged_out（营销页 NEEDLE 误判兜底）', () => {
  assert.ok(src.includes('/account/about'), '缺营销页路径判断');
  assert.ok(/logged_out/.test(src), '缺 logged_out 状态');
  const classify = extractFn(src, 'classify');
  assert.ok(classify.includes('/account/about'), 'classify 里没有营销页分支');
});

check('stepNextCandidates 已接到 passwordNext / totpNext 调用点', () => {
  assert.ok(src.includes('stepNextCandidates(SEL.passwordNext'), '密码步骤未加闸门');
  const totpCalls = (src.match(/stepNextCandidates\(SEL\.totpNext/g) || []).length;
  assert.ok(totpCalls >= 2, `TOTP 提交点只接了 ${totpCalls} 处（首次 + 重试应 2 处）`);
});

/* ------------------------------------------------------------------ *
 * 5) 真实快照行为断言（用 docs/google-dom 的 DOM 复核候选）
 * ------------------------------------------------------------------ */

console.log('\n=== 真实快照行为断言 ===');

const hit = (sel) => queryAll(sel);

check('emailInput 三条候选都唯一命中 vis=true 的 identifierId', () => {
  for (const sel of SEL.emailInput) {
    const h = hit(sel);
    assert.strictEqual(h.length, 1, `${sel} 命中 ${h.length} 个`);
    assert.strictEqual(h[0].attrs.id, 'identifierId', `${sel} 命中的不是 identifierId`);
    assert.strictEqual(h[0].visible, true, `${sel} 命中的元素不可见`);
  }
});

check('passwordInput[0] 在真实页 0 命中（诱饵被 aria-hidden 正确排除）', () => {
  const h = hit(SEL.passwordInput[0]);
  assert.strictEqual(h.length, 0, `实际命中 ${h.map(describeEl).join(' | ')}`);
});

check('裸 input[type="password"] 只命中 hiddenPassword（证明诱饵还在，排除不能删）', () => {
  const h = hit('input[type="password"]');
  assert.strictEqual(h.length, 1, `命中 ${h.length} 个`);
  assert.strictEqual(h[0].attrs.name, 'hiddenPassword');
  assert.strictEqual(h[0].visible, false);
});

check('passwordInput 除末位兜底外都不命中任何元素；末位兜底命中的诱饵是 vis=false（fillFirst/waitAny 会跳过，不会误填）', () => {
  const list = SEL.passwordInput;
  for (let i = 0; i < list.length - 1; i++) {
    assert.strictEqual(hit(list[i]).length, 0, `${list[i]} 意外命中`);
  }
  for (const el of hit(list[list.length - 1])) {
    assert.strictEqual(el.attrs.name, 'hiddenPassword');
    assert.strictEqual(el.visible, false, '诱饵若可见就必须重排候选');
  }
});

check('emailNext[0] 唯一命中 <button id=identifierNext>（自身即 button）', () => {
  const h = hit(SEL.emailNext[0]);
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].tag, 'button');
  assert.strictEqual(h[0].attrs.id, 'identifierNext');
  assert.strictEqual(h[0].visible, true);
});

check('风险基线：未加闸门时 button[jsname="Njthtb"] 会误命中 identifierNext', () => {
  const h = hit('button[jsname="Njthtb"]');
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].attrs.id, 'identifierNext', '若这里不再是 identifierNext，闸门逻辑需要重新评估');
});

check('stepNextCandidates 闸门后：identifier 页上 passwordNext / totpNext 0 命中', () => {
  for (const [group, list] of [
    ['passwordNext', SEL.passwordNext],
    ['totpNext', SEL.totpNext]
  ]) {
    const gated = RUNTIME.stepNextCandidates(list, PAGE_URL);
    assert.ok(gated.length >= 1, `${group} 闸门后为空，会静默跳过整个步骤`);
    assert.ok(!gated.some((s) => /Njthtb|name="action"/.test(s)), `${group} 闸门没滤掉通用按钮: ${gated.join(' | ')}`);
    for (const sel of gated) {
      assert.strictEqual(hit(sel).length, 0, `${group} 闸门后仍命中页面元素: ${sel}`);
    }
  }
  // 离开 identifier 页后闸门必须放开，否则密码步骤会点不动
  const pwUrl = 'https://accounts.google.com/v3/signin/challenge/pwd?flowName=WebLiteSignIn';
  assert.deepStrictEqual(RUNTIME.stepNextCandidates(SEL.passwordNext, pwUrl), SEL.passwordNext);
});

check('totpInput 全组在登录首页 0 命中（TOTP 页未到达，符合预期）', () => {
  for (const sel of SEL.totpInput) {
    assert.strictEqual(hit(sel).length, 0, `${sel} 在首页意外命中`);
  }
});

check('迷你引擎计数与浏览器实测 selResults 抽样一致', () => {
  const recorded = new Map();
  for (const group of Object.values(domJson.selResults || {})) {
    for (const r of group) recorded.set(r.sel, r.count);
  }
  const samples = [
    'input[type="email"]',
    '#identifierId',
    'input[name="identifier"]',
    '#identifierNext button',
    '#identifierNext',
    'button:has-text("下一步")',
    'input[type="password"]:not([aria-hidden="true"])',
    'input[type="password"]',
    '#password input[name="Passwd"]'
  ];
  for (const sel of samples) {
    assert.ok(recorded.has(sel), `实测结果里没有这条候选: ${sel}`);
    assert.strictEqual(hit(sel).length, recorded.get(sel), `${sel}: 引擎 ${hit(sel).length} vs 实测 ${recorded.get(sel)}`);
  }
});

/* ------------------------------------------------------------------ *
 * 5.5) 启动参数契约：禁用扩展（不弹「是否添加扩展」提示，也不加载任何扩展）
 * ------------------------------------------------------------------ */

console.log('\n=== 启动参数静态断言（禁扩展）===');

/** 抠出函数体（含花括号），用于只看 args 构造处，不被注释里的同名串蒙混 */
function fnBody(text, name) {
  const re = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(text);
  assert.ok(m, `找不到函数声明: ${name}`);
  const open = text.indexOf('{', text.indexOf('function', m.index));
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`函数 ${name} 花括号未闭合`);
}

check('sidecar.js buildSidecarArgs() 含 --disable-extensions', () => {
  const body = fnBody(sidecarSrc, 'buildSidecarArgs');
  assert.ok(body.includes("'--disable-extensions'"), 'buildSidecarArgs 的参数表里没有 --disable-extensions');
});

check('browser.js buildArgs()（chrome/chromium 共用）含 --disable-extensions', () => {
  const body = fnBody(browserSrc, 'buildArgs');
  // CAMO_ARGS 是展开进来的，两个位置都认
  const ok = body.includes("'--disable-extensions'") || browserSrc.includes("'--disable-extensions'");
  assert.ok(ok, 'buildArgs/CAMO_ARGS 里没有 --disable-extensions');
});

check('两个模式都不带 --disable-default-apps（会改默认 app 列表，影响指纹一致性）', () => {
  assert.ok(!/--disable-default-apps/.test(sidecarSrc.replace(/\/\/.*$/gm, '')), 'sidecar.js 里出现了 --disable-default-apps');
  assert.ok(!/--disable-default-apps/.test(browserSrc.replace(/\/\/.*$/gm, '')), 'browser.js 里出现了 --disable-default-apps');
});

/* ------------------------------------------------------------------ *
 * 6) 汇总
 * ------------------------------------------------------------------ */

const total = pass + fail;
console.log(`\nSEL 候选总数: ${TABLE.length}（源码 ${Object.keys(SEL).length} 组）`);
console.log(`通过 ${pass}/${total}`);
process.exit(fail ? 1 : 0);
