#!/usr/bin/env node
/**
 * src/proxy-policy.js（按动作分级的代理策略）的自检。
 *
 * 不联网、不起浏览器、不碰 data/db.json。
 *
 * 要守住的那句话是：
 * 「登录/链路一类会提交凭据的动作仍然必须走代理；probe/warmup 这类只读动作不该被拦死。」
 *
 * 回归背景：`requireForLogin` 原本是全局开关，runner 对所有 action 都不传 opts，
 * 于是 probe（只读核对登录态）和 warmup 在无代理账号上被 `requires-proxy` 拦掉。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  proxyPolicyFor,
  describePolicy,
  PROXY_REQUIRED_ACTIONS,
  PROXY_OPTIONAL_ACTIONS
} from '../src/proxy-policy.js';
import { ACTIONS } from '../src/runner.js';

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

const REQUIRED = ['login', 'chain', 'family', 'familyremove', 'familycancel', 'familyaccept', 'familysetup', 'payments', 'qrdowngrade', 'agauth', 'agprobe', 'agyquota', 'gcpunlock', 'precheck', 'cloudcheck', 'shellunlock'];
const READONLY = ['launch', 'close', 'verify', 'probe', 'warmup', 'watchlogin', 'childenv', 'containerscan', 'familysync'];
const ENABLED = { proxy: { requireForLogin: true } };
const DISABLED = { proxy: { requireForLogin: false } };

/* ================================================================== *
 * 1. 表本身：清单内容就是契约
 * ================================================================== */
console.log('=== 动作清单 ===');
check('PROXY_REQUIRED_ACTIONS 恰好是十六个必检动作', () => {
  assert.deepStrictEqual([...PROXY_REQUIRED_ACTIONS].sort(), [...REQUIRED].sort());
});
check('PROXY_OPTIONAL_ACTIONS 恰好是九个只读/本地动作', () => {
  assert.deepStrictEqual([...PROXY_OPTIONAL_ACTIONS].sort(), [...READONLY].sort());
});
check('两份清单没有交集', () => {
  const overlap = PROXY_REQUIRED_ACTIONS.filter((a) => PROXY_OPTIONAL_ACTIONS.includes(a));
  assert.deepStrictEqual(overlap, []);
});

/* ================================================================== *
 * 2. 必检动作：默认 requireProxy: true
 * ================================================================== */
console.log('\n=== 必检动作（默认要求代理） ===');
for (const action of REQUIRED) {
  check(`${action} → requireProxy: true（config 默认开启）`, () => {
    const p = proxyPolicyFor(action, ENABLED);
    assert.strictEqual(p.requireProxy, true, `${action} 应当要求代理`);
    assert.strictEqual(p.action, action);
    assert.ok(p.reason && typeof p.reason === 'string', 'reason 必须是非空串');
    assert.match(p.reason, /代理/, `reason 应当说明与代理有关: ${p.reason}`);
  });
}

/* ================================================================== *
 * 3. 只读/本地动作：不强制代理（这次修的核心）
 * ================================================================== */
console.log('\n=== 只读/本地动作（不强制代理） ===');
for (const action of READONLY) {
  check(`${action} → requireProxy: false（只读/本地动作）`, () => {
    const p = proxyPolicyFor(action, ENABLED);
    assert.strictEqual(p.requireProxy, false, `${action} 不该被代理策略拦住`);
    assert.strictEqual(p.action, action);
    assert.match(p.reason, /只读|本地/, `reason 应当写明只读/本地: ${p.reason}`);
    assert.match(p.reason, /不强制代理/, `reason 应当写明不强制代理: ${p.reason}`);
  });
}
check('probe 在无代理账号上不再被拦（回归点）', () => {
  const p = proxyPolicyFor('probe', ENABLED);
  assert.strictEqual(p.requireProxy, false);
  assert.strictEqual(p.action, 'probe');
});
check('warmup 在无代理账号上不再被拦（回归点）', () => {
  const p = proxyPolicyFor('warmup', ENABLED);
  assert.strictEqual(p.requireProxy, false);
});

/* ================================================================== *
 * 4. 未知动作：保守放行，交给 browser 层其它校验
 * ================================================================== */
console.log('\n=== 未知 / 异常入参 ===');
check('未知动作 nonsense → requireProxy: false', () => {
  const p = proxyPolicyFor('nonsense', ENABLED);
  assert.strictEqual(p.requireProxy, false);
  assert.strictEqual(p.action, 'nonsense');
  assert.ok(p.reason.length > 0);
});
check('空 / null / undefined 动作 → requireProxy: false，不抛错', () => {
  for (const a of ['', '   ', null, undefined]) {
    const p = proxyPolicyFor(a, ENABLED);
    assert.strictEqual(p.requireProxy, false, `动作 ${String(a)} 应当放行`);
    assert.strictEqual(typeof p.reason, 'string');
  }
});
check('动作名大小写/空白归一：LOGIN → login 且要求代理', () => {
  const p = proxyPolicyFor('  LOGIN  ', ENABLED);
  assert.strictEqual(p.action, 'login');
  assert.strictEqual(p.requireProxy, true);
});
check('动作名归一：Probe → probe 且放行', () => {
  const p = proxyPolicyFor('Probe', ENABLED);
  assert.strictEqual(p.action, 'probe');
  assert.strictEqual(p.requireProxy, false);
});

/* ================================================================== *
 * 5. 全局限定：只有显式 false 才关掉必检
 * ================================================================== */
console.log('\n=== config.proxy.requireForLogin 全局开关 ===');
check('requireForLogin === false → 必检动作全部变 false', () => {
  for (const action of REQUIRED) {
    const p = proxyPolicyFor(action, DISABLED);
    assert.strictEqual(p.requireProxy, false, `${action} 在全局限定下应当放行`);
    assert.strictEqual(p.action, action);
  }
});
check('requireForLogin === false 不影响只读动作（本来就是 false）', () => {
  for (const action of READONLY) {
    assert.strictEqual(proxyPolicyFor(action, DISABLED).requireProxy, false);
  }
});
check('config 为空对象 {} → 六个必检动作仍是 true', () => {
  for (const action of REQUIRED) {
    assert.strictEqual(proxyPolicyFor(action, {}).requireProxy, true, `${action} 缺省应当要求代理`);
  }
});
check('config 为 undefined → 六个必检动作仍是 true', () => {
  for (const action of REQUIRED) {
    assert.strictEqual(proxyPolicyFor(action, undefined).requireProxy, true, `${action} 缺省应当要求代理`);
  }
});
check('config 只有 proxy 但没写 requireForLogin → 仍是 true', () => {
  for (const action of REQUIRED) {
    assert.strictEqual(proxyPolicyFor(action, { proxy: {} }).requireProxy, true);
  }
});
check('requireForLogin 写成非 false 的其它值（"no"/0/null）→ 仍是 true', () => {
  for (const v of ['no', 0, null]) {
    const p = proxyPolicyFor('login', { proxy: { requireForLogin: v } });
    assert.strictEqual(p.requireProxy, true, `requireForLogin=${String(v)} 只应视为未关闭`);
  }
});
check('config 不是对象（字符串/null）→ 不抛错，必检动作为 true', () => {
  for (const c of ['x', null, 42]) {
    assert.strictEqual(proxyPolicyFor('login', c).requireProxy, true);
  }
});

/* ================================================================== *
 * 6. describePolicy：日志用的一行中文
 * ================================================================== */
console.log('\n=== describePolicy（日志文案） ===');
check('describePolicy 返回非空串且含动作名', () => {
  const line = describePolicy('login', ENABLED);
  assert.strictEqual(typeof line, 'string');
  assert.ok(line.trim().length > 0, '不能是空串');
  assert.ok(line.includes('login'), `应当含动作名: ${line}`);
});
check('describePolicy 每个动作都含中文且含动作名', () => {
  for (const action of [...REQUIRED, ...READONLY, 'nonsense']) {
    const line = describePolicy(action, ENABLED);
    assert.match(line, /[\u4e00-\u9fa5]/, `${action} 的日志行应当是中文: ${line}`);
    assert.ok(line.includes(action), `${action} 的日志行应当含动作名: ${line}`);
  }
});
check('describePolicy 的措辞区分「要求代理」与「不强制代理」', () => {
  assert.match(describePolicy('login', ENABLED), /要求代理/);
  assert.match(describePolicy('probe', ENABLED), /不强制代理/);
  assert.match(describePolicy('login', DISABLED), /不强制代理/);
});
check('describePolicy 对空动作不抛错', () => {
  const line = describePolicy('', ENABLED);
  assert.ok(typeof line === 'string' && line.length > 0);
});

/* ================================================================== *
 * 7. 纯函数：不读全局、不改入参
 * ================================================================== */
console.log('\n=== 纯函数性质 ===');
check('入参 config 未被修改（含嵌套 proxy 对象）', () => {
  const cfg = { proxy: { requireForLogin: true, authInSidecar: 'switch-chrome' } };
  const before = JSON.stringify(cfg);
  proxyPolicyFor('login', cfg);
  proxyPolicyFor('probe', cfg);
  describePolicy('family', cfg);
  assert.strictEqual(JSON.stringify(cfg), before, 'config 被改动了');
});
check('冻结的 config 也能跑（说明没有写入）', () => {
  const cfg = Object.freeze({ proxy: Object.freeze({ requireForLogin: false }) });
  const p = proxyPolicyFor('login', cfg);
  assert.strictEqual(p.requireProxy, false);
  assert.strictEqual(Object.isFrozen(cfg.proxy), true, '冻结状态被破坏');
});
check('返回值每次都是新对象，改结果不会污染后续调用', () => {
  const a = proxyPolicyFor('login', ENABLED);
  const b = proxyPolicyFor('login', ENABLED);
  assert.notStrictEqual(a, b, '返回值应当是新建对象');
  a.requireProxy = false;
  assert.strictEqual(proxyPolicyFor('login', ENABLED).requireProxy, true, '返回值被共享了');
});
check('结果形状固定：恰好 action / requireProxy / reason 三个字段', () => {
  const p = proxyPolicyFor('probe', ENABLED);
  assert.deepStrictEqual(Object.keys(p).sort(), ['action', 'reason', 'requireProxy']);
  assert.strictEqual(typeof p.requireProxy, 'boolean');
  assert.strictEqual(typeof p.reason, 'string');
});

/* ================================================================== *
 * 8. 与 runner 的映射对齐：runner 用到的 action 都在表里
 * ================================================================== */
console.log('\n=== 与 runner 动作集对齐 ===');
check('runner 全部动作都有明确判定（必检 + 只读）', () => {
  // 直接以 runner 的 ACTIONS 导出为准——新增动作漏登记策略表会立刻在这里炸出来
  const runnerActions = ACTIONS;
  const table = [...PROXY_REQUIRED_ACTIONS, ...PROXY_OPTIONAL_ACTIONS].sort();
  assert.deepStrictEqual([...runnerActions].sort(), table, 'runner 动作集与策略表不一致');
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
