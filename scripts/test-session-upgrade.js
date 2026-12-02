#!/usr/bin/env node
/**
 * src/runner.js → shouldRebuildForProxy()（复用实例的代理升级判定）的自检。
 *
 * 不联网、不起浏览器、不写 data/db.json。
 *
 * 要守住的那句话是：
 * 「先用 launch（放行）开出直连实例，再点 login（必检）——这条复用路径必须关窗按代理重建；
 *   但 attach、已有代理、proxyPlan 未知、低风险动作一律不许乱关窗口。」
 *
 * 回归背景：runner.ensureSession() 的复用分支原本是 `if (existing) return existing`，
 * 代理策略在复用路径上从未被执行，登录凭据就从本机出口 IP 发出去了。
 *
 * 为什么不 import 真 runner 的 ensureSession：它会拉进 browser.js / playwright / sidecar，
 * 单测不该起进程。所以判定被抽成纯函数，这里只测纯函数。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { shouldRebuildForProxy } from '../src/runner.js';

/* ---------- 真库守卫：本脚本不写 data/db.json ---------- */
const REAL_DB = path.resolve('data/db.json');
const dbBefore = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;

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

const REQUIRED = ['login', 'chain', 'family', 'familyaccept', 'payments', 'qrdowngrade'];
const READONLY = ['launch', 'close', 'verify', 'probe', 'warmup'];
const ENABLED = { proxy: { requireForLogin: true } };
const DISABLED = { proxy: { requireForLogin: false } };

/* 造 session 的小工具：模拟 browser.js openProfile() 产出的 session 形状 */
const directSession = (extra = {}) => ({
  kind: 'sidecar',
  proxyPlan: {
    action: 'direct',
    effectiveMode: 'sidecar',
    requestedMode: 'sidecar',
    direct: true,
    hasAuth: false,
    reason: '未配置代理，走直连'
  },
  ...extra
});
const proxiedSession = (extra = {}) => ({
  kind: 'sidecar',
  proxyPlan: {
    action: 'sidecar-proxy',
    effectiveMode: 'sidecar',
    requestedMode: 'sidecar',
    direct: false,
    hasAuth: false,
    reason: 'sidecar 模式通过 --proxy-server 带代理（无认证）'
  },
  ...extra
});

/* ================================================================== *
 * 1. 核心路径：直连实例 + 必检动作 → 默认复用并警告，opt-in 才重建
 * ================================================================== */
console.log('=== 核心：launch 直连 → login 默认复用并警告（opt-in 才重建） ===');
check('direct:true + login → rebuild:false + warn:true（默认不关窗）', () => {
  const r = shouldRebuildForProxy('login', directSession(), ENABLED);
  assert.strictEqual(r.rebuild, false, '默认不重建：复用已开的直连窗口，不闪窗不丢页面');
  assert.strictEqual(r.warn, true, '必须提示「本次 login 不会走代理」');
  assert.strictEqual(r.proxyPlanKnown, true, 'proxyPlan 可读');
  assert.match(r.reason, /login/, `reason 应当含动作名: ${r.reason}`);
  assert.match(r.reason, /直连/, `reason 应当说明现有实例是直连: ${r.reason}`);
  assert.match(r.reason, /重建/, `reason 应当出现「重建」开关的说明: ${r.reason}`);
  // opt-in：只有显式打开 rebuildOnDirectForLogin 才恢复「关窗按代理重建」
  const optIn = shouldRebuildForProxy('login', directSession(), {
    proxy: { requireForLogin: true, rebuildOnDirectForLogin: true }
  });
  assert.strictEqual(optIn.rebuild, true, 'opt-in 打开时必须重建（保留原隔离能力）');
});

/* ================================================================== *
 * 2. 不该重建的四种豁免
 * ================================================================== */
console.log('\n=== 豁免：低风险动作 / 已有代理 / 未知 / attach ===');
check('direct:true + probe → rebuild:false（低风险动作不重建）', () => {
  const r = shouldRebuildForProxy('probe', directSession(), ENABLED);
  assert.strictEqual(r.rebuild, false, 'probe 只读，不该关窗口');
  assert.match(r.reason, /probe/);
  assert.match(r.reason, /不要求代理/);
});
check('direct:false + login → rebuild:false（已有代理，满足要求）', () => {
  const r = shouldRebuildForProxy('login', proxiedSession(), ENABLED);
  assert.strictEqual(r.rebuild, false, '已有代理的实例不该重建');
  assert.match(r.reason, /login/);
  assert.match(r.reason, /已走代理/);
});
check('proxyPlan 缺失 + login → rebuild:false（未知不重建）', () => {
  const r = shouldRebuildForProxy('login', { kind: 'sidecar' }, ENABLED);
  assert.strictEqual(r.rebuild, false, 'proxyPlan 缺失时宁可留着窗口');
  assert.strictEqual(r.proxyPlanKnown, false, '应当标记为不可读，供调用方打 dim 日志');
  assert.match(r.reason, /login/);
  assert.match(r.reason, /跳过检查/);
});
check('proxyPlan 形状不对（direct 非布尔）+ login → rebuild:false', () => {
  for (const direct of [undefined, null, 'true', 1]) {
    const r = shouldRebuildForProxy('login', { kind: 'sidecar', proxyPlan: { direct } }, ENABLED);
    assert.strictEqual(r.rebuild, false, `direct=${String(direct)} 不该被当成 true`);
    assert.strictEqual(r.proxyPlanKnown, false);
  }
});
check('proxyPlan 不是对象 + login → rebuild:false', () => {
  for (const plan of [null, 'x', 42, []]) {
    const r = shouldRebuildForProxy('login', { kind: 'sidecar', proxyPlan: plan }, ENABLED);
    assert.strictEqual(r.rebuild, false);
    assert.strictEqual(r.proxyPlanKnown, false);
  }
});
check("kind:'attach' + direct:true + login → rebuild:false（attach 永不重建）", () => {
  const r = shouldRebuildForProxy('login', directSession({ kind: 'attach' }), ENABLED);
  assert.strictEqual(r.rebuild, false, 'attach 是用户自己的浏览器，关了会伤到人');
  assert.match(r.reason, /attach/);
  assert.match(r.reason, /不重建/);
});

/* ================================================================== *
 * 3. 全局开关：requireForLogin=false 就尊重，不重建
 * ================================================================== */
console.log('\n=== 全局开关 requireForLogin=false ===');
check('config.proxy.requireForLogin=false + direct:true + login → rebuild:false', () => {
  const r = shouldRebuildForProxy('login', directSession(), DISABLED);
  assert.strictEqual(r.rebuild, false, '全局关掉代理要求后不该再重建');
  assert.match(r.reason, /login/);
  assert.match(r.reason, /不要求代理/);
});
check('config 缺省（undefined）→ login 仍要求代理，但只警告不重建', () => {
  const r = shouldRebuildForProxy('login', directSession());
  assert.strictEqual(r.rebuild, false, '默认不再关窗重建');
  assert.strictEqual(r.warn, true, '缺省配置下 login 仍要求代理，所以要警告');
});

/* ================================================================== *
 * 4. 六个必检动作逐个：默认复用 + 警告（opt-in 才重建）
 * ================================================================== */
console.log('\n=== 六个必检动作（direct:true 时默认复用 + 警告） ===');
for (const action of REQUIRED) {
  check(`${action} + direct:true → rebuild:false + warn:true`, () => {
    const r = shouldRebuildForProxy(action, directSession(), ENABLED);
    assert.strictEqual(r.rebuild, false, `${action} 要求代理，但默认不关窗重建`);
    assert.strictEqual(r.warn, true, `${action} 要求代理，必须提示本次不会走代理`);
    assert.match(r.reason, new RegExp(action), `reason 应当含动作名 ${action}: ${r.reason}`);
    const optIn = shouldRebuildForProxy(action, directSession(), {
      proxy: { requireForLogin: true, rebuildOnDirectForLogin: true }
    });
    assert.strictEqual(optIn.rebuild, true, `${action} + opt-in 时必须重建`);
  });
}

/* ================================================================== *
 * 5. 五个低风险动作逐个不重建
 * ================================================================== */
console.log('\n=== 五个只读/本地动作（direct:true 时不重建） ===');
for (const action of READONLY) {
  check(`${action} + direct:true → rebuild:false`, () => {
    const r = shouldRebuildForProxy(action, directSession(), ENABLED);
    assert.strictEqual(r.rebuild, false, `${action} 不要求代理，不该关窗口`);
    assert.match(r.reason, new RegExp(action), `reason 应当含动作名 ${action}: ${r.reason}`);
  });
}

/* ================================================================== *
 * 6. 文案与形状
 * ================================================================== */
console.log('\n=== 返回形状 / 中文文案 ===');
check('reason 是中文且含动作名（全部动作 + 全部组合）', () => {
  const cases = [];
  for (const action of [...REQUIRED, ...READONLY, 'nonsense', '']) {
    for (const s of [directSession(), proxiedSession(), { kind: 'attach' }, { kind: 'sidecar' }]) {
      cases.push([action, s]);
    }
  }
  for (const [action, s] of cases) {
    const r = shouldRebuildForProxy(action, s, ENABLED);
    assert.match(r.reason, /[\u4e00-\u9fa5]/, `reason 应当是中文（action=${action}）: ${r.reason}`);
    const shown = String(action == null ? '' : action).trim();
    assert.ok(shown ? r.reason.includes(shown) : r.reason.includes('(空)'), `reason 应当含动作名（action=${action}）: ${r.reason}`);
    assert.strictEqual(typeof r.rebuild, 'boolean');
  }
});
check('结果形状固定：恰好 rebuild / warn / reason / proxyPlanKnown 四个字段', () => {
  const r = shouldRebuildForProxy('login', directSession(), ENABLED);
  assert.deepStrictEqual(Object.keys(r).sort(), ['proxyPlanKnown', 'reason', 'rebuild', 'warn']);
  assert.strictEqual(typeof r.rebuild, 'boolean');
  assert.strictEqual(typeof r.warn, 'boolean');
  assert.strictEqual(typeof r.reason, 'string');
  assert.strictEqual(typeof r.proxyPlanKnown, 'boolean');
});
check('没有现有实例 → rebuild:false（调用方走新开分支）', () => {
  for (const existing of [null, undefined, 0, '']) {
    const r = shouldRebuildForProxy('login', existing, ENABLED);
    assert.strictEqual(r.rebuild, false);
    assert.match(r.reason, /没有可复用的实例/);
  }
});
check('动作名大小写/空白归一：LOGIN + direct:true → 默认复用 + warn', () => {
  const r = shouldRebuildForProxy('  LOGIN  ', directSession(), ENABLED);
  assert.strictEqual(r.rebuild, false);
  assert.strictEqual(r.warn, true);
});

/* ================================================================== *
 * 7. 纯函数：不改入参
 * ================================================================== */
console.log('\n=== 纯函数性质 ===');
check('入参 existing session 未被修改（含嵌套 proxyPlan）', () => {
  const s = directSession();
  const before = JSON.stringify(s);
  shouldRebuildForProxy('login', s, ENABLED);
  shouldRebuildForProxy('probe', s, ENABLED);
  assert.strictEqual(JSON.stringify(s), before, 'existing 被改动了');
});
check('入参 config 未被修改（含嵌套 proxy 对象）', () => {
  const cfg = { proxy: { requireForLogin: true, authInSidecar: 'switch-chrome' } };
  const before = JSON.stringify(cfg);
  for (const action of [...REQUIRED, ...READONLY]) shouldRebuildForProxy(action, directSession(), cfg);
  assert.strictEqual(JSON.stringify(cfg), before, 'config 被改动了');
});
check('冻结的 session / config 也能跑（说明没有写入）', () => {
  const s = Object.freeze({ kind: 'sidecar', proxyPlan: Object.freeze({ direct: true }) });
  const cfg = Object.freeze({ proxy: Object.freeze({ requireForLogin: true }) });
  const r = shouldRebuildForProxy('login', s, cfg);
  assert.strictEqual(r.rebuild, false);
  assert.strictEqual(r.warn, true);
  assert.strictEqual(Object.isFrozen(s.proxyPlan), true, 'proxyPlan 冻结状态被破坏');
});
check('返回值每次都是新对象，改结果不会污染后续调用', () => {
  const a = shouldRebuildForProxy('login', directSession(), ENABLED);
  const b = shouldRebuildForProxy('login', directSession(), ENABLED);
  assert.notStrictEqual(a, b, '返回值应当是新建对象');
  a.warn = false;
  assert.strictEqual(shouldRebuildForProxy('login', directSession(), ENABLED).warn, true);
});

/* ---------- 确认真库没被写脏 ---------- */
let realDbOk = true;
const dbAfter = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;
if (String(dbBefore) !== String(dbAfter)) {
  realDbOk = false;
  console.log('\x1b[31m[FAIL]\x1b[0m data/db.json 被改动了，正在还原');
  if (dbBefore) fs.writeFileSync(REAL_DB, dbBefore);
} else {
  console.log(`\n[OK] data/db.json 未被改动（${dbAfter ? dbAfter.length : 0} 字节）`);
}
if (!realDbOk) fail++;

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
