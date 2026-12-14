#!/usr/bin/env node
/**
 * verify-all.mjs —— 一条命令跑全部自检 + 静态契约检查。
 *
 * 设计约束：
 *   1) 纯 Node ESM，零依赖（只用 node: 内置模块）。
 *   2) 不起浏览器：selftest / fp-audit 需要 Chrome，故意不放进默认路径（见 docs/VERIFY.md）。
 *   3) 静态检查只读文件文本 + 正则，绝不 import 业务模块（src/*.js 顶层有副作用：
 *      bootstrapSettings() / ensureRuntimeDirs() / 起 http server）。
 *   4) 子脚本用 spawnSync 执行，输出原样转发，单条 120s 超时；超时记 TIMEOUT 但继续跑后面的。
 *   5) 子脚本清单自动发现：扫描 scripts/test-*.js（SKIP_TESTS 里的排除），按文件名排序。
 *      以后新增 scripts/test-xxx.js 自动进表，不用再改本文件。
 *
 * 用法：
 *   node scripts/verify-all.mjs                          # 全量（自动发现 + 静态检查）
 *   node scripts/verify-all.mjs --list                   # 只列要跑的子脚本，不执行
 *   node scripts/verify-all.mjs --only=proxy             # 只跑文件名含 proxy 的子脚本
 *   node scripts/verify-all.mjs --only=parser,totp       # 多个片段，逗号分隔
 *   node scripts/verify-all.mjs --only=all               # 显式全量（默认）
 *   node scripts/verify-all.mjs --only=contract --json   # 只跑静态检查
 *
 * 退出码：有 FAIL/TIMEOUT → 1；只有 WARN / 全 PASS → 0；参数错误 → 2。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_TIMEOUT_MS = 120_000;

/* ------------------------------------------------------------------ 参数 */

function parseArgs(argv) {
  const opts = { only: null, json: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false, list: false, noStatic: false };
  let sawTimeout = false;
  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--json') {
      opts.json = true;
      continue;
    }
    if (raw === '--list') {
      opts.list = true;
      continue;
    }
    if (raw === '--no-static') {
      opts.noStatic = true;
      continue;
    }
    const only = /^--only=(.*)$/.exec(raw);
    if (only) {
      opts.only = only[1]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      continue;
    }
    const to = /^--timeout=(\d+)$/.exec(raw);
    if (to) {
      opts.timeoutMs = Math.max(1000, Number(to[1]));
      sawTimeout = true;
      continue;
    }
    return { opts, error: `未知参数 ${raw}` };
  }

  // npm run 会在某些 npm 版本上把 --only / --json 当成自己的配置项吞掉（npm 11 实测），
  // 所以同时支持环境变量：VERIFY_ONLY / VERIFY_JSON / VERIFY_TIMEOUT（npm_config_* 兜底）
  const envOnly = String(process.env.VERIFY_ONLY || process.env.npm_config_only || '').trim();
  if (!opts.only && envOnly) {
    opts.only = envOnly
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  if (!opts.json && /^(1|true|yes|on)$/i.test(String(process.env.VERIFY_JSON || ''))) opts.json = true;
  if (!sawTimeout) {
    const envTo = Number(String(process.env.VERIFY_TIMEOUT || '').trim());
    if (Number.isFinite(envTo) && envTo > 0) opts.timeoutMs = Math.max(1000, envTo);
  }

  return { opts, error: '' };
}

const HELP = `verify-all —— 一条命令跑全部自检 + 静态契约检查

用法:
  node scripts/verify-all.mjs [选项]
  npm run verify

选项:
  --only=<list>   逗号分隔，只跑指定项。可用取值：
                    all                 全部子脚本（默认）
                    <文件名片段>         例: proxy 命中 test-proxy-plan.js + test-proxy-policy.js
                    parser,totp,chain   多个片段，逗号分隔
                    contract            静态契约检查 A~E
  --list          只打印本次会跑的子脚本清单，不执行；退出码 0
  --no-static     不跑静态检查 A~E（只跑子脚本）
  --json          结束前在 stdout 末行输出机器可读结果: VERIFY_JSON {...}
  --timeout=<ms>  单个子脚本超时，默认 ${DEFAULT_TIMEOUT_MS}
  -h, --help      显示本帮助

子脚本发现:
  扫描 scripts/test-*.js（SKIP_TESTS 里登记的排除），按文件名排序后逐个 spawnSync 执行，
  解析末行「通过 N/N」。新增 scripts/test-xxx.js 会被自动收进来，无需改本文件。
  静态检查 A~E 默认总是跑；--only=<片段> 时仍然跑（要关用 --no-static）。

环境变量（npm run 会吞掉 --only/--json 时用）:
  VERIFY_ONLY=contract       等价于 --only=contract
  VERIFY_JSON=1              等价于 --json
  VERIFY_TIMEOUT=30000       等价于 --timeout=30000

退出码:
  0  没有 FAIL（可以有 WARN）
  1  至少一个 FAIL 或 TIMEOUT
  2  参数错误

不做什么:
  不起浏览器、不联网、不写 data/db.json、不 import src/*.js。
  selftest / fp-audit 需要 Chrome，故意不在默认路径里。
`;

/* -------------------------------------------------------------- 输出工具 */

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code) => (s) => (USE_COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const C = {
  green: paint('32'),
  red: paint('31'),
  yellow: paint('33'),
  cyan: paint('36'),
  gray: paint('90'),
  bold: paint('1')
};

/** 中日韩全角字符按 2 列宽计算，保证表格对齐。 */
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c === 0x200b || c === 0x200d || (c >= 0x0300 && c <= 0x036f)) continue;
    const wide =
      c >= 0x1100 &&
      (c <= 0x115f ||
        c === 0x2329 ||
        c === 0x232a ||
        (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe6f) ||
        (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6) ||
        (c >= 0x1f300 && c <= 0x1f64f) ||
        (c >= 0x1f900 && c <= 0x1f9ff) ||
        (c >= 0x20000 && c <= 0x3fffd));
    w += wide ? 2 : 1;
  }
  return w;
}

function padEndW(s, width) {
  const str = String(s);
  return str + ' '.repeat(Math.max(0, width - dispWidth(str)));
}

function truncW(s, width) {
  const str = String(s);
  if (dispWidth(str) <= width) return str;
  let out = '';
  let w = 0;
  for (const ch of str) {
    const cw = dispWidth(ch);
    if (w + cw > width - 1) {
      out += '…';
      break;
    }
    out += ch;
    w += cw;
  }
  return out;
}

const STATUS_COLOR = {
  PASS: C.green,
  FAIL: C.red,
  WARN: C.yellow,
  TIMEOUT: C.red,
  SKIP: C.gray
};

function paintStatus(status) {
  return STATUS_COLOR[status] || String;
}

/* -------------------------------------------------------------- 文件工具 */

function readIfExists(rel) {
  const abs = path.join(ROOT, rel);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function lineAt(src, index) {
  let n = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === '\n') n++;
  return n;
}

/** src/**\/*.js + public/*.js —— 只做静态文本扫描用。 */
function listJsFiles() {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile() && /\.(js|mjs|cjs)$/.test(e.name)) out.push(childRel);
    }
  };
  walk('src');
  try {
    for (const e of fs.readdirSync(path.join(ROOT, 'public'), { withFileTypes: true })) {
      if (e.isFile() && /\.js$/.test(e.name)) out.push(`public/${e.name}`);
    }
  } catch {
    /* public/ 不存在就算了 */
  }
  return out.sort();
}

/* ================================================================ 子脚本 */

const SCRIPT_DIR = 'scripts';
const TEST_FILE_RE = /^test-.*\.js$/;

/**
 * 免责名单：已知会起浏览器 / 联网 / 需要真实账号或外部二进制的测试脚本，默认跳过。
 * 只有确认能在无头环境里独立跑完、且不写 data/db.json，才从这张表里拿掉。
 */
const SKIP_TESTS = [
  // 形如 'test-selftest.js' —— 需要 Chrome，故意不进默认路径
];

/** test-chain-plan.js -> chain-plan */
function scriptIdFromFile(file) {
  return file.replace(/^test-/, '').replace(/\.js$/, '');
}

/** 扫描 scripts/test-*.js，排除 SKIP_TESTS，按文件名升序。 */
function discoverTestScripts() {
  const dir = path.join(ROOT, SCRIPT_DIR);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { specs: [], skipped: [], error: `读不到 ${SCRIPT_DIR}/：${e.message}` };
  }

  const specs = [];
  const skipped = [];
  for (const e of entries) {
    if (!e.isFile() || !TEST_FILE_RE.test(e.name)) continue;
    if (SKIP_TESTS.includes(e.name)) {
      skipped.push(e.name);
      continue;
    }
    specs.push({
      id: scriptIdFromFile(e.name),
      file: e.name,
      script: `${SCRIPT_DIR}/${e.name}`,
      title: `子脚本 ${e.name}`
    });
  }
  specs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  skipped.sort();
  return { specs, skipped, error: '' };
}

/** --only 里的静态检查别名（不对应任何文件）。 */
const STATIC_TOKENS = ['contract', 'static'];

/**
 * 按 --only 片段挑子脚本。
 * @returns {{picked: object[], unmatched: string[], all: boolean}}
 */
function selectScripts(specs, tokens) {
  if (!tokens.length || tokens.includes('all')) return { picked: specs.slice(), unmatched: [], all: true };

  const frags = tokens.filter((t) => t !== 'all' && !STATIC_TOKENS.includes(t));
  const unmatched = [];
  const picked = [];
  for (const frag of frags) {
    const hit = specs.filter((s) => s.file.toLowerCase().includes(frag) || s.id.toLowerCase().includes(frag));
    if (!hit.length) unmatched.push(frag);
    for (const h of hit) if (!picked.includes(h)) picked.push(h);
  }
  // 回到发现顺序（文件名升序），不受 --only 书写顺序影响
  picked.sort((a, b) => specs.indexOf(a) - specs.indexOf(b));
  return { picked, unmatched, all: false };
}

function runScriptTest(spec, timeoutMs) {
  const abs = path.join(ROOT, spec.script);
  if (!fs.existsSync(abs)) {
    return {
      ...spec,
      kind: 'script',
      status: 'SKIP',
      detail: `文件不存在: ${spec.script}`,
      items: []
    };
  }

  const started = Date.now();
  // stdout 走管道以便解析「通过 X/Y」，随后立即原样回写 —— 输出照样透出，
  // 只是可能整段到达而不是逐行流式；stderr 直接继承。
  const r = spawnSync(process.execPath, [spec.script], {
    cwd: ROOT,
    stdio: ['inherit', 'pipe', 'inherit'],
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  const ms = Date.now() - started;

  if (r.stdout && r.stdout.length) {
    process.stdout.write(r.stdout);
    if (r.stdout[r.stdout.length - 1] !== 0x0a) process.stdout.write('\n');
  }

  const text = r.stdout ? r.stdout.toString('utf8') : '';
  const tally = /通过\s+(\d+)\s*\/\s*(\d+)/.exec(text);
  const etimedout = r.error && r.error.code === 'ETIMEDOUT';
  const killedByTimeout = etimedout || (r.status === null && r.signal === 'SIGTERM' && ms >= timeoutMs - 1000);

  let status;
  let detail;
  if (killedByTimeout) {
    status = 'TIMEOUT';
    detail = `超时 ${timeoutMs}ms 被终止`;
  } else if (r.status === 0) {
    status = 'PASS';
    detail = tally ? `通过 ${tally[1]}/${tally[2]}` : '退出码 0';
  } else {
    status = 'FAIL';
    detail = tally ? `通过 ${tally[1]}/${tally[2]}（有红项）` : `退出码 ${r.status}${r.signal ? ` / ${r.signal}` : ''}`;
    if (r.error && !etimedout) detail += ` / ${r.error.message}`;
  }

  return {
    ...spec,
    kind: 'script',
    status,
    detail,
    ms,
    exitCode: r.status,
    signal: r.signal || '',
    tally: tally ? { pass: Number(tally[1]), total: Number(tally[2]) } : null,
    items: []
  };
}

/* ============================================================ 静态检查 A */

function checkRoutesVsActions() {
  const serverSrc = readIfExists('src/server.js');
  const runnerSrc = readIfExists('src/runner.js');
  if (serverSrc === null || runnerSrc === null) {
    return {
      id: 'A',
      title: 'A 路由 vs 动作',
      kind: 'contract',
      status: 'SKIP',
      detail: `${serverSrc === null ? 'src/server.js ' : ''}${runnerSrc === null ? 'src/runner.js' : ''} 缺失`,
      items: []
    };
  }

  const items = [];
  const actBlock = /export\s+const\s+ACTIONS\s*=\s*\[([\s\S]*?)\]/.exec(runnerSrc);
  if (!actBlock) {
    return {
      id: 'A',
      title: 'A 路由 vs 动作',
      kind: 'contract',
      status: 'FAIL',
      detail: 'src/runner.js 里找不到 export const ACTIONS = [...]',
      items: [{ level: 'FAIL', msg: '无法解析 ACTIONS 数组' }]
    };
  }
  const actions = [...actBlock[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);

  // 只检查 POST /api/accounts/:id/:action。容器确认路由也有两个捕获组，
  // 但第二个是 jobId；账号动作分支外的 action 字段也不属于 Runner。
  const route = [...serverSrc.matchAll(/^([ \t]*)const\s+\w+\s*=\s*p\.match\(\s*\/(\^[^\n]*?\$)\/\s*\);/gm)]
    .find(m => normalizeRegexRoute(m[2]) === '/api/accounts/:x/:x');
  // server.js 的路由分支在同一缩进的 } 结束；不能把后续无关端点的 action 算进来。
  const rest = route ? serverSrc.slice(route.index) : '';
  const end = route && new RegExp(`^${route[1]}\\}[ \\t]*\\r?$`, 'm').exec(rest);
  const handler = end ? rest.slice(0, end.index) : '';
  const gate = /ACTIONS\.includes\s*\(\s*action\s*\)/.exec(handler);
  if (!gate) {
    const detail = '未找到 /api/accounts/:id/:action 路由及其 ACTIONS 门禁';
    return { id: 'A', title: 'A 路由 vs 动作', kind: 'contract', status: 'FAIL', detail, items: [{ level: 'FAIL', msg: detail }] };
  }
  const localOnly = [];
  const needsRunner = [];
  for (const m of handler.matchAll(/\baction\s*===\s*'([^']+)'/g)) {
    const at = { name: m[1], line: lineAt(serverSrc, route.index + m.index) };
    (m.index < gate.index ? localOnly : needsRunner).push(at);
  }

  const missingInRunner = needsRunner.filter((sa) => !actions.includes(sa.name));
  for (const m of missingInRunner) {
    items.push({
      level: 'FAIL',
      msg: `server.js:${m.line} 分派了动作 "${m.name}"，但 runner.js 的 ACTIONS 里没有`,
      file: 'src/server.js',
      line: m.line
    });
  }

  // 用真实的整条路由正则，而非全文件第一条含两个捕获组的行。
  const routeRe = new RegExp(route[2]);
  const routeClassSrc = /\(([^()]+)\)\$$/.exec(route[2])?.[1] || '';
  const routeLineNo = lineAt(serverSrc, route.index);
  const unroutable = actions.filter(a => !routeRe.test(`/api/accounts/0123456789ab/${a}`));
  for (const a of unroutable) {
    items.push({
      level: 'FAIL',
      msg: `runner.js 的动作 "${a}" 不匹配路由字符类 ${routeClassSrc}，POST /api/accounts/:id/${a} 永远进不来`,
      file: 'src/runner.js'
    });
  }

  // 白名单动作 vs 服务端本地动作有没有重名冲突
  const bothSides = localOnly.filter((l) => actions.includes(l.name));
  for (const b of bothSides) {
    items.push({
      level: 'WARN',
      msg: `"${b.name}" 既是 server 本地动作（server.js:${b.line}）又在 ACTIONS 里，后端会走本地分支，runner 分支不可达`,
      file: 'src/server.js',
      line: b.line
    });
  }

  const fails = items.filter((i) => i.level === 'FAIL').length;
  const detail = fails
    ? `差集 ${missingInRunner.map((x) => x.name).join(',') || '—'}${unroutable.length ? ` / 不可路由 ${unroutable.join(',')}` : ''}`
    : `ACTIONS ${actions.length} 个 · 本地动作 ${localOnly.length} 个(${localOnly.map((x) => x.name).join('/') || '—'}) · 差集 0${routeClassSrc ? ` · 路由类 ${routeClassSrc}@:${routeLineNo}` : ''}`;

  return {
    id: 'A',
    title: 'A 路由 vs 动作',
    kind: 'contract',
    status: fails ? 'FAIL' : items.some((i) => i.level === 'WARN') ? 'WARN' : 'PASS',
    detail,
    actions,
    localActions: localOnly.map((x) => x.name),
    routeClass: routeClassSrc,
    items
  };
}

/* ============================================================ 静态检查 B */

function checkStoreExports() {
  const serverSrc = readIfExists('src/server.js');
  const storeSrc = readIfExists('src/store.js');
  if (serverSrc === null || storeSrc === null) {
    return {
      id: 'B',
      title: 'B store 导出 vs server import',
      kind: 'contract',
      status: 'SKIP',
      detail: 'src/server.js 或 src/store.js 缺失',
      items: []
    };
  }

  const imported = new Set();
  // [^{}] 限定在单个 import 语句内，避免跨语句吞到别的 import { ... } 块
  for (const m of serverSrc.matchAll(/import\s*\{([^{}]*)\}\s*from\s*['"]\.\/store\.js['"]/g)) {
    for (const raw of m[1].split(',')) {
      const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (name) imported.add(name);
    }
  }

  const exported = new Set();
  const exportRes = [
    /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+class\s+([A-Za-z_$][\w$]*)/g
  ];
  for (const re of exportRes) for (const m of storeSrc.matchAll(re)) exported.add(m[1]);
  for (const m of storeSrc.matchAll(/\bexport\s*\{([\s\S]*?)\}/g)) {
    for (const raw of m[1].split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const as = /\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      exported.add(as ? as[1] : part.split(/\s+as\s+/)[0].trim());
    }
  }
  if (/\bexport\s+default\b/.test(storeSrc)) exported.add('default');

  const missing = [...imported].filter((n) => !exported.has(n));
  const items = missing.map((n) => ({
    level: 'FAIL',
    msg: `src/server.js 从 './store.js' 导入 "${n}"，但 src/store.js 没有对应导出`,
    file: 'src/store.js'
  }));
  const unused = [...imported].filter((n) => {
    const uses = [...serverSrc.matchAll(new RegExp(`\\b${n.replace(/[$]/g, '\\$')}\\b`, 'g'))].length;
    return uses <= 1; // 只有 import 那一处
  });
  for (const n of unused) {
    items.push({
      level: 'WARN',
      msg: `"${n}" 被 import 但 server.js 里没有第二处引用（可能是死导入）`,
      file: 'src/server.js'
    });
  }

  return {
    id: 'B',
    title: 'B store 导出 vs server import',
    kind: 'contract',
    status: missing.length ? 'FAIL' : items.length ? 'WARN' : 'PASS',
    detail: missing.length
      ? `缺失 ${missing.join(',')}`
      : `导入 ${imported.size} 个全部有导出（store.js 共导出 ${exported.size} 个）`,
    imported: [...imported].sort(),
    missingFromStore: missing,
    items
  };
}

/* ============================================================ 静态检查 C */

const WILD = (seg) => seg === '*' || /^:[A-Za-z0-9_]+$/.test(seg);

function normalizeFrontendPath(raw) {
  let p = String(raw);
  // 嵌套模板字面量（`/api/accounts${qs ? `?${qs}` : ''}`）会被截断成未闭合的 ${...，
  // 这种情况取 ${ 之前的静态前缀即可（后面本来就是 query）
  if (/\$\{[^}]*$/.test(p)) p = p.slice(0, p.indexOf('${'));
  else p = p.replace(/\$\{[^}]*\}/g, ':x'); // 模板变量归一成通配段
  p = p.split('#')[0].split('?')[0];
  p = p.replace(/\/+$/, '');
  return p || '/';
}

function normalizeRegexRoute(regexBody) {
  let s = regexBody;
  s = s.replace(/^\^/, '').replace(/\$$/, '');
  s = s.replace(/\\\//g, '/'); // 转义的 /
  s = s.replace(/\([^()]*\)/g, ':x'); // 捕获/非捕获组 → 通配段
  s = s.replace(/\\\./g, '.'); // 转义的点
  s = s.replace(/\\(.)/g, '$1'); // 其余反斜杠转义
  s = s.replace(/\/+$/, '');
  return s;
}

function matchRoute(serverPatterns, frontPath) {
  const b = frontPath.split('/').filter(Boolean);
  let exact = null;
  let prefix = null;
  for (const pat of serverPatterns) {
    const a = pat.split('/').filter(Boolean);
    if (a.length > b.length) continue;
    let ok = true;
    for (let i = 0; i < a.length; i++) {
      if (WILD(a[i]) || WILD(b[i])) continue;
      if (a[i] !== b[i]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (a.length === b.length) {
      exact = pat;
      break;
    }
    if (!prefix) prefix = pat;
  }
  return exact || prefix || null;
}

function collectServerPatterns(serverSrc) {
  const patterns = new Set();
  // 1) 字面量路由：p === '/api/x' / p.startsWith('/api/x') / 任何 '/api/...' 引号字面量
  for (const m of serverSrc.matchAll(/(['"`])(\/api\/[^'"`\n]*)\1/g)) {
    patterns.add(normalizeFrontendPath(m[2]));
  }
  // 2) 正则路由：p.match(/^\/api\/...$/)
  for (const m of serverSrc.matchAll(/\.match\(\s*\/(\^[^\n]*?)\/\s*\)/g)) {
    const body = m[1];
    if (!body.includes('api')) continue;
    patterns.add(normalizeRegexRoute(body));
  }
  patterns.delete('/api'); // 只是 !p.startsWith('/api/') 的静态资源判断
  return [...patterns].sort();
}

function checkFrontendRoutes() {
  const serverSrc = readIfExists('src/server.js');
  if (serverSrc === null) {
    return {
      id: 'C',
      title: 'C 前端接口 vs 注册路由',
      kind: 'contract',
      status: 'SKIP',
      detail: 'src/server.js 缺失',
      items: []
    };
  }

  const serverPatterns = collectServerPatterns(serverSrc);
  const webSource = path.join(ROOT, 'web/src');
  const webFiles = fs.existsSync(webSource) ? fs.readdirSync(webSource, { recursive: true })
    .filter(file => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
    .map(file => `web/src/${file.split(path.sep).join('/')}`)
    .sort() : [];
  const targets = [...webFiles, 'public/login.js', 'public/qr-queue.js', 'gugugaga-desktop/renderer/app.js'];
  const items = [];
  const calls = [];
  const missingFiles = [];

  for (const rel of targets) {
    const src = readIfExists(rel);
    if (src === null) {
      missingFiles.push(rel);
      continue;
    }
    // 只认带引号的字面量，注释里的裸路径不会被抓（避免把文档注释当调用）
    for (const m of src.matchAll(/(['"`])(\/api\/[^'"`\n]*)\1/g)) {
      const raw = m[2];
      const normalized = normalizeFrontendPath(raw);
      if (!normalized.startsWith('/api')) continue;
      const line = lineAt(src, m.index);
      const hit = matchRoute(serverPatterns, normalized);
      const entry = { file: rel, line, raw, normalized, matched: hit };
      calls.push(entry);
      if (!hit) {
        items.push({
          level: 'WARN',
          msg: `${rel}:${line} 调用了 ${normalized}，server.js 里没有可匹配的路由（服务端尚未实现？）`,
          file: rel,
          line
        });
        continue;
      }
      // 只靠「前缀」匹配上的，单独提示一下，方便判断是否真的实现了
      const a = hit.split('/').filter(Boolean);
      const b = normalized.split('/').filter(Boolean);
      if (a.length !== b.length) {
        items.push({
          level: 'WARN',
          msg: `${rel}:${line} 的 ${normalized} 只靠前缀 ${hit} 匹配，建议确认服务端确实处理了这些子路径`,
          file: rel,
          line
        });
      }
    }
  }

  for (const rel of missingFiles) {
    items.push({ level: 'WARN', msg: `${rel} 不存在，跳过该前端入口`, file: rel });
  }

  const unmatched = items.filter((i) => i.msg.includes('没有可匹配的路由'));
  const detail = unmatched.length
    ? `${calls.length} 处调用 · 未注册 ${unmatched.length} 处`
    : `${calls.length} 处调用 / 服务端模式 ${serverPatterns.length} 个 · 全部可匹配`;

  return {
    id: 'C',
    title: 'C 前端接口 vs 注册路由',
    kind: 'contract',
    status: unmatched.length ? 'WARN' : 'PASS',
    detail,
    serverPatterns,
    items,
    calls: calls.map((c) => ({ file: c.file, line: c.line, normalized: c.normalized, matched: c.matched }))
  };
}

/* ============================================================ 静态检查 D */

const REQUIRED_VIEW_KEYS = ['role', 'parentId', 'parentEmail', 'capacity', 'inviteState', 'groupKey', 'slots'];

function extractFunctionBody(src, name) {
  const start = src.search(new RegExp(`function\\s+${name}\\s*\\(`));
  if (start < 0) return null;
  // 简化：函数体到下一个行首的 "}" 为止（本文件里 accountView 是扁平结构）
  const rest = src.slice(start);
  const end = /(^|\n)\}/.exec(rest);
  const limit = end ? rest.indexOf(end[0]) + end[0].length : rest.length;
  return rest.slice(0, limit);
}

function checkViewFields() {
  const candidates = ['src/server.js', 'src/store.js'];
  let file = '';
  let body = null;
  for (const rel of candidates) {
    const src = readIfExists(rel);
    if (src === null) continue;
    const b = extractFunctionBody(src, 'accountView');
    if (b) {
      file = rel;
      body = b;
      break;
    }
  }
  if (!body) {
    return {
      id: 'D',
      title: 'D accountView 字段完整性',
      kind: 'contract',
      status: 'SKIP',
      detail: 'src/server.js 与 src/store.js 里都没有 function accountView(',
      items: []
    };
  }

  const present = [];
  const absent = [];
  const items = [];
  for (const key of REQUIRED_VIEW_KEYS) {
    const re = new RegExp(`\\b${key}\\s*:|view\\.${key}\\s*=|\\b${key}\\s*=`);
    if (re.test(body)) present.push(key);
    else {
      absent.push(key);
      items.push({
        level: 'WARN',
        msg: `accountView() 的返回里没有 ${key} 字段`,
        file
      });
    }
  }

  // slots 只在 role==='master' 时挂上去，值得单独说明（不是缺失，但前端要按条件读）
  const slotsConditional = /if\s*\([^)]*role[^)]*\)\s*view\.slots\s*=/.test(body);
  if (slotsConditional && present.includes('slots')) {
    items.push({
      level: 'WARN',
      msg: 'slots 仅在 role === "master" 时挂到 view 上；前端读 acc.slots 需允许 undefined',
      file
    });
  }
  if (/\.\.\.\s*acc\b/.test(body)) {
    items.push({ level: 'WARN', msg: 'accountView() 里对 acc 做了展开（...acc），字段集合取决于 store 实际存储', file });
  }

  return {
    id: 'D',
    title: 'D accountView 字段完整性',
    kind: 'contract',
    status: absent.length ? 'WARN' : items.length ? 'WARN' : 'PASS',
    detail: absent.length
      ? `缺 ${absent.join(',')}`
      : `${present.length}/${REQUIRED_VIEW_KEYS.length} 个字段齐（${file}）${slotsConditional ? ' · slots 条件挂载' : ''}`,
    present,
    absent,
    items
  };
}

/* ============================================================ 静态检查 E */

function checkDangerousPatterns() {
  const files = listJsFiles();
  const items = [];
  const hits = {};

  for (const rel of files) {
    const src = readIfExists(rel);
    if (src === null) continue;
    const isFrontend = rel.startsWith('public/') || rel.includes('/renderer/');
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      const ln = i + 1;
      const pushHit = (kind, snippet) => {
        (hits[rel] ||= []).push({ line: ln, kind, snippet });
        items.push({
          level: 'WARN',
          msg: `${rel}:${ln} ${kind} → ${snippet}`,
          file: rel,
          line: ln,
          kind
        });
      };

      // innerHTML = ... 但不是清空（= '' / = "" / = ``）
      const ih = /\binnerHTML\s*=\s*(.*)$/.exec(line);
      if (ih) {
        const rhs = ih[1].trim();
        const clears = /^(''|""|``)\s*;?\s*(\/\/.*)?$/.test(rhs);
        if (!clears) {
          if (rhs === '' || rhs.startsWith('//')) {
            // 跨行赋值：真正的内容在下一行，抓下一行当摘要
            const next = (lines[i + 1] || '').trim();
            pushHit('innerHTML 跨行赋值', next ? truncW(next, 58) : '（下一行为空）');
          } else {
            pushHit('innerHTML 赋非空值', truncW(rhs, 58));
          }
        }
      }
      if (/\beval\s*\(/.test(line)) pushHit('eval(', truncW(line.trim(), 58));
      if (/new\s+Function\s*\(/.test(line)) pushHit('new Function(', truncW(line.trim(), 58));
      void isFrontend;
    });
  }

  const total = items.length;
  const byFile = Object.entries(hits).map(([f, list]) => ({
    file: f,
    count: list.length,
    lines: list.map((h) => h.line),
    kinds: [...new Set(list.map((h) => h.kind))]
  }));

  const srcHits = byFile.filter((b) => b.file.startsWith('src/'));
  return {
    id: 'E',
    title: 'E 危险写法扫描',
    kind: 'contract',
    status: total ? 'WARN' : 'PASS',
    detail: total
      ? `${total} 处：src ${srcHits.reduce((n, b) => n + b.count, 0)} / 前端 ${total - srcHits.reduce((n, b) => n + b.count, 0)}（扫描 ${files.length} 个文件）`
      : `扫描 ${files.length} 个文件 · 未见 innerHTML/eval/new Function`,
    scannedFiles: files.length,
    byFile,
    items
  };
}

/* ================================================================ 主流程 */

function printTable(results) {
  const headers = ['检查项', '结果', '详情'];
  const rows = results.map((r) => [r.title, r.status, r.detail || '']);
  const widths = headers.map((h, i) =>
    Math.max(dispWidth(h), ...rows.map((r) => dispWidth(r[i])))
  );
  // 详情列不无限长
  const maxDetail = 76;
  widths[2] = Math.min(widths[2], maxDetail);

  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  const line = (cells) => cells.map((c, i) => padEndW(truncW(c, widths[i]), widths[i])).join(' | ');

  console.log('');
  console.log(C.bold(line(headers)));
  console.log(C.gray(sep));
  for (const r of results) {
    const cells = [r.title, r.status, r.detail || ''];
    // 先按原始文本补齐宽度，再上色：ANSI 不占列宽，对齐不会被破坏
    const col0 = padEndW(truncW(cells[0], widths[0]), widths[0]);
    const col1 = paintStatus(r.status)(padEndW(cells[1], widths[1]));
    const col2 = padEndW(truncW(cells[2], widths[2]), widths[2]);
    console.log(`${col0} | ${col1} | ${col2}`);
  }
  console.log(C.gray(sep));
}

function printItems(results) {
  for (const r of results) {
    const items = r.items || [];
    if (!items.length) continue;
    const fails = items.filter((i) => i.level === 'FAIL').length;
    const warns = items.length - fails;
    console.log('');
    console.log(C.bold(`[${r.id}] ${r.title} —— ${fails} FAIL / ${warns} WARN`));
    for (const it of items.slice(0, 40)) {
      const tag = it.level === 'FAIL' ? C.red('FAIL') : C.yellow('WARN');
      console.log(`  ${tag} ${it.msg}`);
    }
    if (items.length > 40) console.log(C.gray(`  … 另有 ${items.length - 40} 条，见 --json`));
  }
}

function main() {
  const { opts, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.error(`参数错误：${error}\n`);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  /* ---------------------------------------------------- 发现 + 选片 */
  const discovered = discoverTestScripts();
  if (discovered.error) {
    console.error(`环境错误：${discovered.error}`);
    process.exit(2);
  }
  const specs = discovered.specs;
  const tokens = (opts.only || []).filter(Boolean);
  const { picked, unmatched, all } = selectScripts(specs, tokens);
  if (unmatched.length) {
    console.error(
      `参数错误：--only 不认识 ${unmatched.join(',')}（不认识任何子脚本文件名片段）\n` +
        `可选：all, contract, ${specs.map((s) => s.id).join(', ') || '（未发现子脚本）'}\n` +
        `也可以用文件名片段，如 --only=proxy`
    );
    console.error('');
    console.error(HELP);
    process.exit(2);
  }
  const runStatic = !opts.noStatic;
  const onlyDesc = all ? 'all' : tokens.length ? tokens.join(',') : 'contract';
  const staticDesc = runStatic ? '静态检查 A~E 跑' : '静态检查 A~E 跳过（--no-static）';

  /* ------------------------------------------------------------ --list */
  if (opts.list) {
    console.log(C.bold('=== gugugaga verify-all --list ==='));
    console.log(
      C.gray(
        `${SCRIPT_DIR}/ 匹配 ${TEST_FILE_RE} · 发现 ${specs.length} 个 · 本次选中 ${picked.length} 个 · ${staticDesc} · 选项 ${onlyDesc}`
      )
    );
    if (!picked.length) {
      console.log(C.yellow('（没有选中任何子脚本）'));
    }
    picked.forEach((s, i) => {
      console.log(`  ${i + 1}. ${s.title}${C.gray(`   → node ${s.script}`)}`);
    });
    if (discovered.skipped.length) {
      console.log(C.gray(`  SKIP_TESTS 排除 ${discovered.skipped.length} 个: ${discovered.skipped.join(', ')}`));
    }
    if (opts.json) {
      console.log('');
      console.log(
        `VERIFY_LIST_JSON ${JSON.stringify({
          tool: 'gugugaga-verify-all',
          action: 'list',
          count: picked.length,
          discovered: specs.length,
          scripts: picked.map((s) => s.script),
          skipped: discovered.skipped,
          static: runStatic,
          only: onlyDesc
        })}`
      );
    }
    process.exit(0);
  }

  const startedAt = new Date();
  const t0 = Date.now();
  const results = [];

  console.log(C.bold('=== gugugaga verify-all ==='));
  console.log(
    C.gray(
      `cwd ${ROOT} · node ${process.version} · ${startedAt.toISOString()} · 子脚本超时 ${opts.timeoutMs}ms · 选项 ${onlyDesc}`
    )
  );
  console.log(
    C.gray(`自动发现 ${specs.length} 个子脚本（${SCRIPT_DIR}/test-*.js）· 本次选中 ${picked.length} 个 · ${staticDesc}`)
  );
  console.log(C.gray('（不起浏览器：selftest / fp-audit 需要 Chrome，不在本次范围内）'));

  for (const spec of specs) {
    if (!picked.includes(spec)) {
      results.push({ ...spec, kind: 'script', status: 'SKIP', detail: '未选中（--only）', items: [] });
      continue;
    }
    console.log('');
    console.log(C.cyan(`--- ${spec.title} :: node ${spec.script} ---`));
    results.push(runScriptTest(spec, opts.timeoutMs));
  }

  if (runStatic) {
    console.log('');
    console.log(C.cyan('--- 静态契约检查（只读文本 + 正则，不 import 业务模块） ---'));
    results.push(checkRoutesVsActions());
    results.push(checkStoreExports());
    results.push(checkFrontendRoutes());
    results.push(checkViewFields());
    results.push(checkDangerousPatterns());
  } else {
    for (const [id, title] of [
      ['A', 'A 路由 vs 动作'],
      ['B', 'B store 导出 vs server import'],
      ['C', 'C 前端接口 vs 注册路由'],
      ['D', 'D accountView 字段完整性'],
      ['E', 'E 危险写法扫描']
    ]) {
      results.push({ id, title, kind: 'contract', status: 'SKIP', detail: '未选中（--no-static）', items: [] });
    }
  }

  printTable(results);
  printItems(results);

  const summary = { pass: 0, fail: 0, warn: 0, skip: 0, failIds: [] };
  for (const r of results) {
    if (r.status === 'PASS') summary.pass++;
    else if (r.status === 'SKIP') summary.skip++;
    else if (r.status === 'WARN') summary.warn++;
    else {
      summary.fail++; // FAIL / TIMEOUT 都算红
      summary.failIds.push(`${r.id}:${r.status}`);
    }
  }
  const durationMs = Date.now() - t0;
  const exitCode = summary.fail > 0 ? 1 : 0;

  console.log('');
  console.log(
    C.bold(
      `汇总: ${summary.pass} PASS / ${summary.fail} FAIL / ${summary.warn} WARN / SKIP ${summary.skip}`
    ) +
      C.gray(`   (${durationMs}ms${summary.failIds.length ? ` · 红项: ${summary.failIds.join(' ')}` : ''})`)
  );
  if (exitCode === 0 && summary.warn) {
    console.log(C.yellow('判定：无 FAIL，有 WARN → 退出码 0。WARN 不代表通过，见 docs/VERIFY.md'));
  }
  if (exitCode !== 0) {
    console.log(C.red(`判定：存在 FAIL/TIMEOUT → 退出码 ${exitCode}`));
  }

  if (opts.json) {
    const payload = {
      tool: 'gugugaga-verify-all',
      version: 1,
      ok: exitCode === 0,
      exitCode,
      startedAt: startedAt.toISOString(),
      durationMs,
      node: process.version,
      only: onlyDesc,
      staticChecks: runStatic,
      discovered: specs.map((s) => s.script),
      selected: picked.map((s) => s.script),
      skippedTests: discovered.skipped,
      timeoutMs: opts.timeoutMs,
      summary: {
        pass: summary.pass,
        fail: summary.fail,
        warn: summary.warn,
        skip: summary.skip,
        failIds: summary.failIds
      },
      results: results.map((r) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        status: r.status,
        detail: r.detail,
        ms: r.ms,
        exitCode: r.exitCode,
        tally: r.tally,
        items: r.items || []
      }))
    };
    console.log('');
    console.log(`VERIFY_JSON ${JSON.stringify(payload)}`);
  }

  process.exit(exitCode);
}

main();
