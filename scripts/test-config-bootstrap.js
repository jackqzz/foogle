#!/usr/bin/env node
/**
 * scripts/test-config-bootstrap.js —— 配置落盘策略回归。
 *
 * 守的是这个系统性坑：config/settings.json 曾经是 DEFAULTS 的全量快照，
 * 于是改 src/config.js 里的默认值会被快照静默覆盖（实例：login.challengeWaitMs
 * 默认值改成 300000 后运行时仍是 0）。
 *
 * 契约：
 *   1) config/settings.json 只存「用户显式改过的值」，任何与 DEFAULTS 相同
 *      的叶子键都是冗余快照 → 违规。
 *   2) bootstrapSettings() 首次启动只落 {}，绝不再写 deepMerge(DEFAULTS, {})。
 *   3) 首次启动行为在临时目录里实测（拷贝一份 src/config.js，ROOT 自然指向
 *      临时目录），不碰仓库里的真文件。
 *   4) config/settings.example.json 是 DEFAULTS 的完整展开，只供阅读，运行时
 *      不读它 —— 想知道有哪些键看 example，不会被快照钉住。
 *   5) saveConfig() 落盘的是剪枝版（只留与 DEFAULTS 不同的键），内存 config
 *      仍是完整版；从落盘态 reloadConfig() 必须与内存态深相等（零语义漂移）。
 *      守的是 Web UI 保存一次配置就把 73 个默认键重新钉回文件的旧坑。
 *
 * 纯 Node ESM、零依赖、不联网、不开浏览器。
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_SRC = path.join(ROOT, 'src/config.js');
const SETTINGS = path.join(ROOT, 'config/settings.json');
const EXAMPLE = path.join(ROOT, 'config/settings.example.json');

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

/* ---------------------------------------------------------------- 工具 */

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (isObj(v)) {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
    return out;
  }
  return v;
}
const deepEq = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

function leafCount(o) {
  return Object.values(o).reduce((n, v) => n + (isObj(v) ? leafCount(v) : 1), 0);
}

/** 逐个叶子键展开成 {'a.b.c': value} */
function flatten(o, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isObj(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

/** 从 src/config.js 源码里抠出 DEFAULTS 字面量并求值（只读文本，不 import） */
function extractBraced(text, marker) {
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `源码里找不到 ${marker}`);
  const open = text.indexOf('{', start);
  assert.ok(open >= 0, `${marker} 后面没有 {`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 的花括号没闭合`);
}

/** 抠出某个顶层 function 的函数体文本（export 可有可无） */
function extractFunctionBody(text, name) {
  const re = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(text);
  assert.ok(m, `源码里找不到 function ${name}(`);
  const start = m.index;
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${name} 的函数体没闭合`);
}

/** 在临时 cwd 里跑一段 ESM 代码，返回 spawnSync 结果 */
function runNode(code, cwd) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true
  });
}

const srcText = fs.readFileSync(CONFIG_SRC, 'utf8');
const DEFAULTS = new Function(`return ${extractBraced(srcText, 'const DEFAULTS = ')};`)();
const DEF_FLAT = flatten(DEFAULTS);

/* -------------------------------------------------- A. 真实仓库 settings.json */

console.log('=== A. config/settings.json 不得是 DEFAULTS 快照 ===');

let settings = null;
check('A1 config/settings.json 存在、是合法 JSON 对象', () => {
  assert.ok(fs.existsSync(SETTINGS), 'config/settings.json 不存在');
  settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  assert.ok(isObj(settings), `顶层必须是对象，实际 ${typeof settings}`);
});

check('A2 不含「值等于 DEFAULTS」的叶子键（冗余快照）', () => {
  const flat = flatten(settings);
  const offenders = Object.entries(flat)
    .filter(([k, v]) => k in DEF_FLAT && deepEq(DEF_FLAT[k], v))
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  assert.deepStrictEqual(
    offenders,
    [],
    `以下 ${offenders.length} 个键等于默认值，属于纯冗余快照，应删除：\n    ${offenders.join('\n    ')}`
  );
});

check('A3 不含 DEFAULTS 里不存在的键（拼错的键会静默失效）', () => {
  const unknown = Object.keys(flatten(settings)).filter((k) => !(k in DEF_FLAT));
  assert.deepStrictEqual(unknown, [], `未知键：${unknown.join(', ')}`);
});

/* ------------------------------------------------ B. bootstrapSettings 源码 */

console.log('\n=== B. bootstrapSettings() 不再全量落盘 ===');

const bootBody = extractFunctionBody(srcText, 'bootstrapSettings');

check('B1 函数体里没有 JSON.stringify(deepMerge(DEFAULTS ...) 这种全量落盘', () => {
  assert.ok(
    !/JSON\.stringify\s*\(\s*deepMerge\s*\(\s*DEFAULTS/.test(bootBody),
    'bootstrapSettings() 仍在写 deepMerge(DEFAULTS, {}) 的全量快照'
  );
  assert.ok(
    !/JSON\.stringify\s*\(\s*DEFAULTS/.test(bootBody),
    'bootstrapSettings() 仍在写 DEFAULTS 全量快照'
  );
});

check("B2 函数体写的是一个空对象 {}，DEFAULTS 保持唯一真值来源", () => {
  assert.ok(/writeFileSync\s*\(\s*SETTINGS_PATH\s*,\s*['"`]\{\}\\?n?['"`]/.test(bootBody), `实际函数体：${bootBody.slice(0, 400)}`);
});

check('B3 refreshSettingsExample() 存在且写的是 DEFAULTS 全量展开', () => {
  const body = extractFunctionBody(srcText, 'refreshSettingsExample');
  assert.ok(/JSON\.stringify\s*\(\s*DEFAULTS/.test(body), 'example 模板应当来自 DEFAULTS 全量展开');
});

check('B4 readSettings() 只读 settings.json，不读 example 模板', () => {
  const body = extractFunctionBody(srcText, 'readSettings');
  assert.ok(/SETTINGS_PATH/.test(body), 'readSettings 应读 SETTINGS_PATH');
  assert.ok(!/EXAMPLE_PATH|settings\.example/.test(body), 'readSettings 不能读 example 模板');
});

/* --------------------------------------- C. 临时目录实测首次启动（ROOT 隔离） */

console.log('\n=== C. 临时目录实测首次启动 ===');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-cfg-boot-'));
fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
fs.copyFileSync(CONFIG_SRC, path.join(tmpRoot, 'src/config.js'));
const tmpConfigUrl = pathToFileURL(path.join(tmpRoot, 'src/config.js')).href;
const tmpSettingsPath = path.join(tmpRoot, 'config/settings.json');
const tmpExamplePath = path.join(tmpRoot, 'config/settings.example.json');

const bootRun = runNode(`const m = await import(${JSON.stringify(tmpConfigUrl)}); m.bootstrapSettings();`, tmpRoot);

check('C1 首次启动（settings.json 不存在）会生成文件且不抛错', () => {
  assert.strictEqual(bootRun.status, 0, `子进程失败：${bootRun.stderr || bootRun.stdout}`);
  assert.ok(fs.existsSync(tmpSettingsPath), '没有生成 config/settings.json');
});

check('C2 生成内容解析后是空对象 {}（不含 DEFAULTS 的键）', () => {
  const raw = fs.readFileSync(tmpSettingsPath, 'utf8');
  const parsed = JSON.parse(raw);
  assert.deepStrictEqual(parsed, {}, `实际内容：${raw}`);
  assert.strictEqual(Object.keys(parsed).length, 0, `实际内容：${raw}`);
});

check('C3 生成的 example 是 DEFAULTS 全量展开（叶子键数与值都一致）', () => {
  assert.ok(fs.existsSync(tmpExamplePath), '没有生成 config/settings.example.json');
  const parsed = JSON.parse(fs.readFileSync(tmpExamplePath, 'utf8'));
  assert.deepStrictEqual(canon(parsed), canon(DEFAULTS), 'example 与 DEFAULTS 不一致');
  assert.strictEqual(leafCount(parsed), leafCount(DEFAULTS), `${leafCount(parsed)} vs ${leafCount(DEFAULTS)}`);
});

check('C4 已存在的 settings.json 不被 bootstrap 覆盖（幂等）', () => {
  fs.writeFileSync(tmpSettingsPath, '{\n  "port": 9999\n}\n', 'utf8');
  const r = runNode(`const m = await import(${JSON.stringify(tmpConfigUrl)}); m.bootstrapSettings();`, tmpRoot);
  assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(tmpSettingsPath, 'utf8')), { port: 9999 });
});

/* -------------------------- D. DEFAULTS 真的生效（临时副本里改默认值即生效） */

console.log('\n=== D. 改 DEFAULTS 即生效（不再被 settings.json 钉住） ===');

const tmpRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-cfg-live-'));
fs.mkdirSync(path.join(tmpRoot2, 'src'), { recursive: true });
const patched = srcText.replace(/challengeWaitMs:\s*-?\d+/, 'challengeWaitMs: 123456');
fs.writeFileSync(path.join(tmpRoot2, 'src/config.js'), patched, 'utf8');
const tmp2Url = pathToFileURL(path.join(tmpRoot2, 'src/config.js')).href;

// 先跑首次启动生成 settings.json（应为 {}），再读运行时值
const liveChild = `
const m = await import(${JSON.stringify(tmp2Url)});
m.bootstrapSettings();
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const leaves = (o) => Object.values(o).reduce((n, v) => n + (isObj(v) ? leaves(v) : 1), 0);
console.log(JSON.stringify({
  wait: m.config.login.challengeWaitMs,
  port: m.config.port,
  provider: m.config.sms.provider,
  leaves: leaves(m.config)
}));
`;
const liveRun = runNode(liveChild, tmpRoot2);
const liveOut = (liveRun.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
let live = null;

check('D1 临时副本里把 DEFAULTS.login.challengeWaitMs 改成 123456，运行时就是 123456', () => {
  assert.ok(/challengeWaitMs:\s*123456/.test(patched), '打补丁失败：源码里没找到 challengeWaitMs 字段');
  assert.strictEqual(liveRun.status, 0, `子进程失败：${liveRun.stderr || liveRun.stdout}`);
  live = JSON.parse(liveOut);
  assert.strictEqual(live.wait, 123456, `实际 ${live.wait}（说明默认值仍被 settings.json 覆盖）`);
});

check('D2 其余默认值同样来自 DEFAULTS（深合并完整，叶子键数对齐）', () => {
  assert.ok(live, 'D1 没有产出运行时值');
  assert.strictEqual(live.port, DEFAULTS.port, `port=${live.port}`);
  assert.strictEqual(live.provider, DEFAULTS.sms.provider, `sms.provider=${live.provider}`);
  assert.strictEqual(live.leaves, leafCount(DEFAULTS), `叶子键数 ${live.leaves} vs ${leafCount(DEFAULTS)}`);
});

/* ------------------------------------ E. 仓库内 example + 真实运行时配置一致性 */

console.log('\n=== E. 仓库内 example 与运行时配置 ===');

check('E1 config/settings.example.json 存在且含关键节 login/family/payments/fingerprint/proxy', () => {
  assert.ok(fs.existsSync(EXAMPLE), 'config/settings.example.json 不存在');
  const ex = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  for (const section of ['login', 'family', 'payments', 'fingerprint', 'proxy']) {
    assert.ok(isObj(ex[section]), `example 缺少 ${section} 节`);
  }
});

check('E2 example 覆盖 DEFAULTS 全部叶子键（无漂移）', () => {
  const ex = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  assert.deepStrictEqual(Object.keys(flatten(ex)).sort(), Object.keys(DEF_FLAT).sort());
});

check('E3 真实运行时 config = deepMerge(DEFAULTS, settings.json)，逐叶子键核对', () => {
  const r = runNode(
    `const m = await import(${JSON.stringify(pathToFileURL(CONFIG_SRC).href)});
     console.log(JSON.stringify(m.config));`,
    ROOT
  );
  assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
  const runtime = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop());
  const flatRuntime = flatten(runtime);
  const flatSettings = flatten(settings);
  assert.deepStrictEqual(Object.keys(flatRuntime).sort(), Object.keys(DEF_FLAT).sort(), '运行时键集合与 DEFAULTS 不一致');
  for (const [k, v] of Object.entries(flatRuntime)) {
    const expected = k in flatSettings ? flatSettings[k] : DEF_FLAT[k];
    assert.ok(deepEq(v, expected), `${k}: 运行时 ${JSON.stringify(v)}，期望 ${JSON.stringify(expected)}`);
  }
  assert.strictEqual(leafCount(runtime), leafCount(DEFAULTS));
});

/* ------------------------------- F. saveConfig：落盘剪枝、内存完整，语义零漂移 */

console.log('\n=== F. saveConfig 只落用户改过的键（内存态 vs 落盘态） ===');

const cfgMod = await import(pathToFileURL(CONFIG_SRC).href); // 模块顶层无副作用（不调 bootstrapSettings、不起服务）

check('F1 pruneDefaults 是纯函数：不改入参、不污染 DEFAULTS，且按规则剪枝', () => {
  const input = {
    port: 8787, // = DEFAULTS → 剔除
    headless: true, // ≠ DEFAULTS → 保留
    login: { retry: 1, challengeWaitMs: 999 }, // retry 剔除，challengeWaitMs 保留
    family: { invitees: [] }, // [] 与 DEFAULTS 的 [] 相同 → 整枝剪空
    myOwnKey: { a: 1 }, // DEFAULTS 没有 → 整枝保留
    extraScalar: null // DEFAULTS 没有 → 保留
  };
  const inSnap = JSON.stringify(input);
  const defSnap = JSON.stringify(DEFAULTS);
  const out = cfgMod.pruneDefaults(input);
  assert.strictEqual(JSON.stringify(input), inSnap, '入参被修改');
  assert.strictEqual(JSON.stringify(DEFAULTS), defSnap, 'DEFAULTS 被修改');
  assert.deepStrictEqual(out, {
    headless: true,
    login: { challengeWaitMs: 999 },
    myOwnKey: { a: 1 },
    extraScalar: null
  });
  assert.deepStrictEqual(cfgMod.pruneDefaults({ login: { retry: 1 } }), {}, '剪空的对象上层必须一并剔除');
});

const tmpRoot3 = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-cfg-save-'));
fs.mkdirSync(path.join(tmpRoot3, 'src'), { recursive: true });
fs.copyFileSync(CONFIG_SRC, path.join(tmpRoot3, 'src/config.js'));
const tmp3Url = pathToFileURL(path.join(tmpRoot3, 'src/config.js')).href;
const saveChild = `
const fs = await import('node:fs');
const m = await import(${JSON.stringify(tmp3Url)});
m.bootstrapSettings();
const P = 'config/settings.json';
const read = () => JSON.parse(fs.readFileSync(P, 'utf8'));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const leaves = (o) => Object.values(o).reduce((n, v) => n + (isObj(v) ? leaves(v) : 1), 0);
const canon = (v) => Array.isArray(v) ? v.map(canon) : (isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const out = { step0: read(), mem0Leaves: leaves(m.config) };
m.saveConfig({ headless: true });
out.step1 = read();
out.mem1Leaves = leaves(m.config);
m.saveConfig({ headless: false });
out.step2 = read();
out.step2Text = fs.readFileSync(P, 'utf8');
m.saveConfig({ login: { challengeWaitMs: 123456 } });
out.step3 = read();
m.saveConfig({ myOwnKey: 1 });
out.step4 = read();
out.mem4Leaves = leaves(m.config);
out.memChallenge = m.config.login.challengeWaitMs;
out.memPort = m.config.port;
const memSnap = JSON.stringify(canon(m.config));
m.reloadConfig(); // = deepMerge(DEFAULTS, readSettings())：从落盘态重建
out.roundtripEqual = JSON.stringify(canon(m.config)) === memSnap;
out.roundtripLeaves = leaves(m.config);
out.roundtripChallenge = m.config.login.challengeWaitMs;
console.log(JSON.stringify(out));
`;
const saveRun = runNode(saveChild, tmpRoot3);
const saveOut = (saveRun.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
let save = null;
try {
  save = JSON.parse(saveOut);
} catch {
  save = null;
}

check('F2 saveConfig({headless:true}) → 落盘只有 headless，不含 port 等默认键', () => {
  assert.strictEqual(saveRun.status, 0, `子进程失败：${saveRun.stderr || saveRun.stdout}`);
  assert.ok(save, `子进程输出无法解析：${saveOut}`);
  assert.deepStrictEqual(save.step0, {}, `首次启动应为 {}，实际 ${JSON.stringify(save.step0)}`);
  assert.deepStrictEqual(save.step1, { headless: true });
  assert.ok(!('port' in save.step1), '默认键 port 被钉回文件了');
});

check('F3 改回默认值 saveConfig({headless:false}) → 落盘回到 {}（无空壳残留）', () => {
  assert.ok(save, '子进程输出无法解析');
  assert.deepStrictEqual(save.step2, {});
  assert.strictEqual(save.step2Text, '{}\n', `文件字节内容不是 {}\\n：${JSON.stringify(save.step2Text)}`);
});

check('F4 嵌套改动 saveConfig({login:{challengeWaitMs:123456}}) → 只留该叶子，不含 login.retry', () => {
  assert.ok(save, '子进程输出无法解析');
  assert.deepStrictEqual(save.step3, { login: { challengeWaitMs: 123456 } });
  assert.ok(!('retry' in (save.step3.login || {})), 'login.retry 这类默认子键被钉回文件了');
  assert.deepStrictEqual(Object.keys(save.step3.login), ['challengeWaitMs']);
});

check('F5 用户自定义键 saveConfig({myOwnKey:1}) → 被保留，且之前的非默认改动不丢', () => {
  assert.ok(save, '子进程输出无法解析');
  assert.deepStrictEqual(save.step4, { login: { challengeWaitMs: 123456 }, myOwnKey: 1 });
  const empties = [];
  (function walk(o, prefix) {
    for (const [k, v] of Object.entries(o)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (isObj(v)) {
        if (Object.keys(v).length === 0) empties.push(key);
        else walk(v, key);
      }
    }
  })(save.step4, '');
  assert.deepStrictEqual(empties, [], `落盘文件里有空壳对象：${empties.join(', ')}`);
});

check('F6 内存 config 仍是完整版（73 键），不被剪枝影响', () => {
  assert.ok(save, '子进程输出无法解析');
  assert.strictEqual(save.mem0Leaves, leafCount(DEFAULTS), `{} 落盘时内存应有 ${leafCount(DEFAULTS)} 个叶子键，实际 ${save.mem0Leaves}`);
  assert.strictEqual(save.mem1Leaves, leafCount(DEFAULTS));
  assert.strictEqual(save.mem4Leaves, leafCount(DEFAULTS) + 1, `自定义键应计入内存（+1），实际 ${save.mem4Leaves}`);
  assert.strictEqual(save.memChallenge, 123456);
  assert.strictEqual(save.memPort, DEFAULTS.port);
});

check('F7 剪枝零漂移：落盘文件重新 deepMerge(DEFAULTS,…) 与内存 config 深相等', () => {
  assert.ok(save, '子进程输出无法解析');
  assert.strictEqual(save.roundtripEqual, true, '剪枝造成了语义漂移：reloadConfig() 与内存 config 不一致');
  assert.strictEqual(save.roundtripLeaves, leafCount(DEFAULTS) + 1);
  assert.strictEqual(save.roundtripChallenge, 123456);
});

/* ---------------------------------------------------------------- 收尾 */

for (const dir of [tmpRoot, tmpRoot2, tmpRoot3]) fs.rmSync(dir, { recursive: true, force: true });

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
