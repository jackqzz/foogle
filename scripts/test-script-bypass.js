#!/usr/bin/env node
/**
 * test-script-bypass.js —— 静态契约：scripts/ 下每一处 openProfile() 都必须对代理闸门表态。
 *
 * 修的是什么回归：
 *   `config.proxy.requireForLogin` 默认 true，`src/browser.js:openProfile()` 读的是
 *   `opts.requireProxy ?? config.proxy?.requireForLogin`。runner 链路按动作分级传了
 *   `proxyPolicyFor(action).requireProxy`（src/runner.js），**但 scripts/*.js 这条旁路没传**，
 *   于是审计/自检这类本地探针脚本在无代理账号上被 `requires-proxy` 拦死：
 *   `npm run audit` 从 24/24 变成 exit=1，0.95s 卡在第一个实例，sidecar 根本没起。
 *
 * 本测试不启浏览器、不 import src/*（那些模块顶层有 bootstrapSettings / 起 http server 的副作用），
 * 只读 scripts/*.js 的文本，断言每个调用点二选一：
 *   a) 显式写了 `requireProxy: <boolean>` —— 本地/探针类脚本写 false（等价 probe/warmup 豁免），
 *      真实账号类脚本写 true；
 *   b) 该文件在 BYPASS_ALLOWED 白名单里，且给出理由 —— 用于「故意让闸门生效、不传 requireProxy」
 *      的真实账号流程（qr-downgrade.js --email）。白名单是**留闸门**的登记表，不是放行表：
 *      文件一旦在白名单里，它的调用点就不许再传 requireProxy:false（否则语义自相矛盾）。
 *
 * 用法：
 *   node scripts/test-script-bypass.js
 *   node scripts/test-script-bypass.js --verbose    # 打印每个调用点的解析结果
 *
 * 退出码：0 = 全 PASS；1 = 有 FAIL。末行固定输出「通过 N/N」，供 verify-all.mjs 解析。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_DIR = path.join(ROOT, 'scripts');
const SELF = 'test-script-bypass.js';
const VERBOSE = process.argv.includes('--verbose');

/**
 * 白名单：这些文件里的 openProfile() **故意**不传 requireProxy —— 闸门必须留着。
 * 理由写清楚，`BYPASS_ALLOWED 理由非空` 那条断言会检查。
 */
const BYPASS_ALLOWED = {
  'qr-downgrade.js':
    '--email 分支用账号自己的 profile（已登录 cookie）真实提交 accounts.google.com 降级请求，' +
    '属 proxy-policy 的 qrdowngrade 一档「会提交凭据/改动账号状态」，代理闸门保留，只改进了被拦时的报错提示'
};

/* ------------------------------------------------------------------ 断言收集 */

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || '' });
  const tag = ok ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m';
  console.log(`${tag} ${name}${detail ? `\x1b[90m → ${detail}\x1b[0m` : ''}`);
}

/* ------------------------------------------------------------------ 注释剥离
 * 把注释替换成空格、保留换行（偏移量与行号完全不变），这样后续正则不会命中注释里的示例代码。
 * 字符串原样保留：`openProfile(` 出现在字符串里也是假阳性，靠下方的前导字符规则再挡一次。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (c === '/' && d === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          out += src[i] + (src[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += src[i];
        const done = src[i] === quote;
        i++;
        if (done) break;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 从 '(' 的偏移往后找配对的 ')'，跳过字符串内容。返回参数文本（不含括号）。 */
function readArgs(text, openParenIdx) {
  let depth = 0;
  let i = openParenIdx;
  let quote = null;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) {
        return { args: text.slice(openParenIdx + 1, i), end: i };
      }
    }
  }
  return { args: text.slice(openParenIdx + 1), end: text.length, unterminated: true };
}

/* 前导字符白名单：`(` / `=` / `,` / `{` / `[` / `;` / 行首 / 空白。
 * 故意不含 `|` `/` `!` `\` —— 正则字面量里的 `!/ensureSession\(|openProfile\(/` 因此不会误判。 */
const CALL_RE = /(?:^|[\s;{}()=,\[])\s*openProfile\s*\(/gm;

function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/** 收集 scripts/*.js 里所有真实调用点（去掉注释、排除本测试文件）。 */
function scanCallSites() {
  const files = fs
    .readdirSync(SCRIPT_DIR)
    .filter((f) => f.endsWith('.js') && f !== SELF)
    .sort();
  const sites = [];
  for (const file of files) {
    const abs = path.join(SCRIPT_DIR, file);
    const raw = fs.readFileSync(abs, 'utf8');
    const code = stripComments(raw);
    const rawLines = raw.split(/\r?\n/);
    CALL_RE.lastIndex = 0;
    let m;
    while ((m = CALL_RE.exec(code))) {
      const hitIdx = m.index + m[0].length - 'openProfile('.length;
      const openParen = code.indexOf('(', hitIdx + 'openProfile'.length);
      const { args, unterminated } = readArgs(code, openParen);
      const line = lineOf(code, hitIdx);
      sites.push({
        file,
        line,
        args: args.replace(/\s+/g, ' ').trim(),
        hasRequireProxy: /requireProxy\s*:/.test(args),
        explicitFalse: /requireProxy\s*:\s*false\b/.test(args),
        explicitTrue: /requireProxy\s*:\s*true\b/.test(args),
        unterminated: Boolean(unterminated),
        /** 调用点上方 8 行（原始文本）里是否有注释：豁免必须留理由 */
        commentAbove: rawLines
          .slice(Math.max(0, line - 9), line - 1)
          .some((l) => /^\s*(\/\/|\*|\/\*)/.test(l)),
        entry: BYPASS_ALLOWED[file] || null
      });
    }
  }
  return { sites, files };
}

/* ------------------------------------------------------------------ 主流程 */

console.log('\n=== scripts/*.js 的 openProfile() 代理闸门静态契约 ===\n');
const { sites, files } = scanCallSites();
console.log(`扫描 ${files.length} 个脚本，识别到 ${sites.length} 处 openProfile() 调用：`);
for (const s of sites) {
  const verdict = s.hasRequireProxy
    ? `requireProxy: ${s.explicitFalse ? 'false（显式豁免）' : s.explicitTrue ? 'true（要求代理）' : '表达式'}`
    : s.entry
      ? '未传 / 白名单：闸门保留'
      : '未传 / 不在白名单';
  console.log(`  - ${s.file}:${s.line}  ${verdict}`);
  if (VERBOSE) console.log(`      参数: ${s.args || '(空)'}`);
}
console.log('');

const byFile = (name) => sites.filter((s) => s.file === name);
const fpAudit = byFile('fp-audit.js');
const selftest = byFile('selftest.js');

/* 1. 扫描器自检：防止正则失效导致「零调用点 → 全绿」的空跑。
 * 已知真实调用点恰好 4 处（fp-audit 2 / selftest 1 / qr-downgrade 1）；
 * test-chain-plan.js:377 的正则字面量与 test-session-upgrade.js:44 的块注释必须被排除，
 * 否则这里的数字会对不上 —— 这本身就是扫描精度的回归测试。 */
check(
  '扫描器识别到真实调用点（5 处，覆盖 fp-audit / selftest / qr-downgrade / test-fingerprint-live）',
  sites.length === 5 && fpAudit.length === 2 && selftest.length === 1 && byFile('qr-downgrade.js').length === 1 && byFile('test-fingerprint-live.js').length === 1,
  `调用点 ${sites.length}：fp-audit=${fpAudit.length}、selftest=${selftest.length}、qr-downgrade=${byFile('qr-downgrade.js').length}`
);

/* 2. 核心：每个调用点必须对闸门表态 */
const unguarded = sites.filter((s) => !s.hasRequireProxy && !s.entry);
check(
  '每处 openProfile() 要么显式 requireProxy，要么在白名单里并注明理由',
  unguarded.length === 0,
  unguarded.length
    ? `漏表态：${unguarded.map((s) => `${s.file}:${s.line}`).join(', ')}`
    : `${sites.filter((s) => s.hasRequireProxy).length} 处显式传参 + ${sites.filter((s) => !s.hasRequireProxy && s.entry).length} 处白名单留闸门`
);

/* 3. 本地探针类必须**显式 false**（省略 = 走全局默认 true = 直接拦死，正是这次的回归） */
const localProbes = [...fpAudit, ...selftest];
check(
  'fp-audit.js 两处 + selftest.js 一处均为显式 requireProxy: false',
  localProbes.length === 3 && localProbes.every((s) => s.explicitFalse),
  localProbes.map((s) => `${s.file}:${s.line}=${s.hasRequireProxy ? (s.explicitFalse ? 'false' : '非false') : '未传'}`).join(' ')
);

/* 4. 白名单必须真的是「留闸门」：既白名单又传 false 属语义冲突 */
const allowedSites = sites.filter((s) => s.entry);
const conflict = allowedSites.filter((s) => s.hasRequireProxy);
check(
  '白名单文件里的调用点确实没传 requireProxy（留闸门，不是放行）',
  allowedSites.length > 0 && conflict.length === 0,
  allowedSites.length
    ? `${allowedSites.map((s) => `${s.file}:${s.line} 未传`).join('、')}${conflict.length ? ` / 冲突 ${conflict.length}` : ''}`
    : '白名单里的文件没有 openProfile 调用（白名单过期）'
);

/* 5. 白名单条目有效性：文件存在、确有此调用、理由写清楚 */
const allowedNames = Object.keys(BYPASS_ALLOWED);
check(
  'BYPASS_ALLOWED 条目有效（文件存在 / 有调用 / 理由 >= 20 字）',
  allowedNames.length > 0 &&
    allowedNames.every(
      (f) => byFile(f).length > 0 && String(BYPASS_ALLOWED[f]).trim().length >= 20
    ),
  allowedNames.map((f) => `${f}:${byFile(f).length} 处调用`).join('、')
);

/* 6. 留闸门的那一处必须带可操作报错，不能只剩一行策略原因 */
let qrSrc = '';
try {
  qrSrc = fs.readFileSync(path.join(SCRIPT_DIR, 'qr-downgrade.js'), 'utf8');
} catch {
  qrSrc = '';
}
check(
  'qr-downgrade.js 闸门保留且补了「配代理」可操作提示',
  /不会豁免代理闸门/.test(qrSrc) &&
    /accounts\[\]/.test(qrSrc) &&
    /--attach/.test(qrSrc) &&
    /--flow/.test(qrSrc) &&
    !/openProfile\(account,\s*\{[^}]*requireProxy/.test(qrSrc),
  '含「不会豁免代理闸门」+ accounts[].proxy + --attach/--flow 兜底，且调用点没塞 requireProxy'
);

/* 7. 显式豁免的调用点必须在上方留注释说明理由 */
const exemptedNoComment = sites.filter((s) => s.hasRequireProxy && !s.commentAbove);
check(
  '每处显式 requireProxy 的调用点上方有注释说明理由',
  exemptedNoComment.length === 0,
  exemptedNoComment.length
    ? `缺注释：${exemptedNoComment.map((s) => `${s.file}:${s.line}`).join(', ')}`
    : `${sites.filter((s) => s.hasRequireProxy).length} 处都有注释`
);

const pass = results.filter((r) => r.ok).length;
const total = results.length;
console.log(`\n通过 ${pass}/${total}`);
process.exit(pass === total ? 0 : 1);
