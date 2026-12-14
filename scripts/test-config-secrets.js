#!/usr/bin/env node
/**
 * scripts/test-config-secrets.js —— 配置密钥脱敏往返回归。
 *
 * 守的是这个坑：GET /api/config 过去是浅拷贝 `{...config}`，把 roxy/adspower 的 apiKey、
 * sms.apiKey、push.targets.*.token、auth.adminPassword 全部明文发给浏览器。
 *
 * 契约：
 *   1) maskConfig：已配密钥 → SECRET_MASK；未配 → ''；非密钥字段原样保留。
 *   2) maskConfig 不改入参（深相等快照）。
 *   3) stripMaskedSecrets：掩码字段被删（= 用户没改）；真实新值保留；空串保留（= 清空）。
 *   4) 往返：maskConfig → 直接回填 → stripMaskedSecrets → 空 patch（一颗叶子都不丢）。
 *   5) 部分修改：只改一项，其余掩码全被剥离，只留用户真改的那项。
 *   6) unmaskField：掩码/空白 → undefined（用已存）；真实值原样。
 *   7) 真实 DEFAULTS 展开后不含任何明文密钥叶子被 maskConfig 漏掉（按路径清单核对）。
 *
 * 纯 Node ESM、零依赖、不联网。
 */
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { maskConfig, stripMaskedSecrets, unmaskField, SECRET_MASK } = await import(
  path.join(ROOT, 'src/config-secrets.js')
);
/* 只读模块导出的运行时 config（settings.json 已存在/不存在都不影响），不落盘 */
const { config: runtimeConfig } = await import(path.join(ROOT, 'src/config.js'));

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

const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
      : v;
const deepEq = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const FIXTURE = {
  port: 8787,
  locale: 'zh-CN',
  auth: { adminEmail: 'admin@foogle.local', adminPassword: 'seedPass123' },
  adspower: { baseUrl: 'http://h:50325', apiKey: 'adsKey' },
  roxy: { baseUrl: 'http://h:50000', apiKey: 'roxyKey' },
  sms: { enabled: true, apiKey: 'smsKey', service: 'go' },
  push: {
    targets: {
      matrixrouter: { baseUrl: 'https://mr', token: 'mrToken', group: 'shared' },
      backup: { baseUrl: '', token: '', enabled: false }
    }
  }
};

console.log('=== A. maskConfig：密钥 → 掩码，其余原样 ===');

check('A1 四个固定密钥叶子被掩码替换', () => {
  const m = maskConfig(FIXTURE);
  assert.strictEqual(m.auth.adminPassword, SECRET_MASK);
  assert.strictEqual(m.adspower.apiKey, SECRET_MASK);
  assert.strictEqual(m.roxy.apiKey, SECRET_MASK);
  assert.strictEqual(m.sms.apiKey, SECRET_MASK);
});

check('A2 push 目标 token 逐个掩码；空 token 保持空串', () => {
  const m = maskConfig(FIXTURE);
  assert.strictEqual(m.push.targets.matrixrouter.token, SECRET_MASK);
  assert.strictEqual(m.push.targets.backup.token, '', '未配置的 token 应留空串，不冒充已配置');
});

check('A3 非密钥字段原样保留（端口/地址/邮箱/服务码）', () => {
  const m = maskConfig(FIXTURE);
  assert.strictEqual(m.port, 8787);
  assert.strictEqual(m.locale, 'zh-CN');
  assert.strictEqual(m.auth.adminEmail, 'admin@foogle.local');
  assert.strictEqual(m.roxy.baseUrl, 'http://h:50000');
  assert.strictEqual(m.sms.service, 'go');
  assert.strictEqual(m.push.targets.matrixrouter.baseUrl, 'https://mr');
  assert.strictEqual(m.push.targets.matrixrouter.group, 'shared');
  assert.strictEqual(m.push.targets.backup.enabled, false);
});

check('A4 不改入参（掩码视图与真实配置互相隔离）', () => {
  const snap = JSON.stringify(canon(FIXTURE));
  const m = maskConfig(FIXTURE);
  assert.strictEqual(JSON.stringify(canon(FIXTURE)), snap, '入参被修改');
  m.roxy.apiKey = 'tampered';
  m.push.targets.matrixrouter.baseUrl = 'tampered';
  assert.strictEqual(FIXTURE.roxy.apiKey, 'roxyKey', '改返回值污染了原配置');
  assert.strictEqual(FIXTURE.push.targets.matrixrouter.baseUrl, 'https://mr');
});

check('A5 缺省/残缺配置不抛错（无 push、无 auth、非对象）', () => {
  assert.deepStrictEqual(maskConfig({}), {});
  assert.deepStrictEqual(maskConfig(), {});
  assert.deepStrictEqual(maskConfig({ push: {} }), { push: {} });
  assert.deepStrictEqual(maskConfig({ auth: null }), { auth: null });
});

console.log('\n=== B. stripMaskedSecrets：掩码 = 没改，删掉 ===');

check('B1 往返：整份掩码视图回填 → 密钥叶子全部消失，非密钥原样', () => {
  const patch = stripMaskedSecrets(maskConfig(FIXTURE));
  const expected = JSON.parse(JSON.stringify(FIXTURE));
  delete expected.auth.adminPassword;
  delete expected.adspower.apiKey;
  delete expected.roxy.apiKey;
  delete expected.sms.apiKey;
  delete expected.push.targets.matrixrouter.token;
  delete expected.push.targets.backup.token; // 本来就是空串，不是掩码
  expected.push.targets.backup.token = '';
  assert.deepStrictEqual(patch, expected, `实际 ${JSON.stringify(patch)}`);
});

check('B2 只改一项：其余掩码全剥离，只留真改的那项', () => {
  const view = maskConfig(FIXTURE);
  view.roxy.apiKey = 'newRoxyKey';
  view.push.targets.matrixrouter.token = 'newMrToken';
  const patch = stripMaskedSecrets(view);
  assert.strictEqual(patch.roxy.apiKey, 'newRoxyKey');
  assert.strictEqual(patch.push.targets.matrixrouter.token, 'newMrToken');
  assert.ok(!('adminPassword' in patch.auth), 'adminPassword 掩码应被剥离');
  assert.ok(!('apiKey' in patch.sms), 'sms.apiKey 掩码应被剥离');
  assert.strictEqual(patch.roxy.baseUrl, 'http://h:50000', '非密钥字段应保留');
});

check('B3 清空（空串）= 真的要清掉，不能被当成掩码剥离', () => {
  const view = maskConfig(FIXTURE);
  view.sms.apiKey = '';
  const patch = stripMaskedSecrets(view);
  assert.ok('apiKey' in patch.sms, '空串必须保留，否则无法清空密钥');
  assert.strictEqual(patch.sms.apiKey, '');
});

check('B4 剥离后与原配置深合并 → 密钥不丢（真实 saveConfig 语义）', () => {
  const view = maskConfig(FIXTURE);
  const patch = stripMaskedSecrets(view);
  const merge = (base, p) => {
    const out = { ...base };
    for (const [k, v] of Object.entries(p)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') out[k] = merge(out[k], v);
      else out[k] = v;
    }
    return out;
  };
  const after = merge(FIXTURE, patch);
  assert.strictEqual(after.auth.adminPassword, 'seedPass123');
  assert.strictEqual(after.roxy.apiKey, 'roxyKey');
  assert.strictEqual(after.sms.apiKey, 'smsKey');
  assert.strictEqual(after.push.targets.matrixrouter.token, 'mrToken');
});

check('B5 非对象 patch 原样返回（数组/字符串/null 不炸）', () => {
  assert.strictEqual(stripMaskedSecrets(null), null);
  assert.strictEqual(stripMaskedSecrets('x'), 'x');
  const arr = ['********'];
  assert.strictEqual(stripMaskedSecrets(arr), arr);
  assert.deepStrictEqual(arr, ['********'], '数组不该被就地清理');
});

console.log('\n=== C. unmaskField：探测接口的「没填就用已存」 ===');

check('C1 掩码/空白/undefined → undefined（回落后端已存值）', () => {
  for (const v of [SECRET_MASK, '', '   ', null, undefined]) {
    assert.strictEqual(unmaskField(v), undefined, `输入 ${JSON.stringify(v)}`);
  }
});

check('C2 真实值原样返回（含首尾空白已 trim）', () => {
  assert.strictEqual(unmaskField('realKey'), 'realKey');
  assert.strictEqual(unmaskField('  realKey  '), 'realKey');
});

console.log('\n=== D. 覆盖核对：DEFAULTS 里所有密钥叶子都被纳入 ===');

check('D1 DEFAULTS 的每个密钥型叶子在 maskConfig 后都是掩码或空串', () => {
  const m = maskConfig(runtimeConfig);
  const leaves = [];
  (function walk(o, p) {
    for (const [k, v] of Object.entries(o)) {
      const key = p ? `${p}.${k}` : k;
      if (/^(token|apiKey|adminPassword)$/.test(k)) leaves.push([key, v]);
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, key);
    }
  })(m, '');
  const missed = leaves.filter(([, v]) => v !== '' && v !== SECRET_MASK);
  assert.deepStrictEqual(missed, [], `这些密钥叶子没被脱敏：${JSON.stringify(missed)}`);
  assert.ok(leaves.length >= 5, `应至少找到 5 个密钥叶子（auth/adspower/roxy/sms/push），实际 ${leaves.length}`);
});

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
