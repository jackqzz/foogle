#!/usr/bin/env node
/**
 * src/proxy-plan.js（代理决策）的自检。
 *
 * 不联网、不起浏览器、不碰 data/db.json。核心验收点只有一句话：
 * 「有代理就必须真的走代理；不能启动就报错，绝不静默直连」。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { planProxy } from '../src/proxy-plan.js';
import { parseProxy } from '../src/proxy.js';
import { config } from '../src/config.js';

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

const acct = (proxy) => ({ id: 'acc1', email: 'a@gmail.com', proxy });
const SIDECAR = { requireProxy: false, authInSidecar: 'switch-chrome' };

/* ================================================================== *
 * 1. attach：不改行为
 * ================================================================== */
console.log('=== attach 模式（不改行为） ===');
check('attach + 带认证代理 → attach-ignore，代理由原实例决定', () => {
  const p = planProxy(acct('http://u:p@1.2.3.4:8080'), 'attach', { requireProxy: true });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'attach-ignore');
  assert.strictEqual(p.effectiveMode, 'attach');
  assert.strictEqual(p.reason, '接管外部实例，代理由原实例决定');
  assert.strictEqual(p.proxyServer, null, 'attach 不注入 --proxy-server');
  assert.strictEqual(p.playwrightProxy, null, 'attach 不注入 playwright proxy');
});
check('attach + 无代理 + requireProxy:true 仍然放行（不因策略拒绝接管）', () => {
  const p = planProxy(acct(''), 'attach', { requireProxy: true });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'attach-ignore');
});

/* ================================================================== *
 * 2. 无代理
 * ================================================================== */
console.log('\n=== 无代理：策略拒绝 vs 直连 ===');
check('无代理 + requireProxy:true → ok:false / requires-proxy', () => {
  const p = planProxy(acct(''), 'sidecar', { requireProxy: true, authInSidecar: 'switch-chrome' });
  assert.strictEqual(p.ok, false);
  assert.strictEqual(p.action, 'requires-proxy');
  assert.strictEqual(p.direct, false, '被拒绝 ≠ 直连');
  assert.strictEqual(p.proxyServer, null);
  assert.strictEqual(p.playwrightProxy, null);
  assert.ok(p.reason.includes('未配置代理'), p.reason);
});
check('无代理 + requireProxy:false → direct 且 direct:true', () => {
  const p = planProxy(acct(''), 'sidecar', { requireProxy: false });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'direct');
  assert.strictEqual(p.direct, true);
  assert.strictEqual(p.proxyServer, null);
  assert.strictEqual(p.reason, '未配置代理，走直连');
});
check('proxy 为 undefined / 空串 / 纯空格 都等价于无代理', () => {
  for (const v of [undefined, '', '   ', null]) {
    const p = planProxy({ email: 'a@gmail.com', proxy: v }, 'sidecar', { requireProxy: false });
    assert.strictEqual(p.action, 'direct', `proxy=${JSON.stringify(v)} 应判直连`);
    assert.strictEqual(p.direct, true);
  }
});

/* ================================================================== *
 * 3. 有代理、无认证
 * ================================================================== */
console.log('\n=== 无认证代理 ===');
check('http://1.2.3.4:8080 + sidecar → sidecar-proxy / --proxy-server / direct:false', () => {
  const p = planProxy(acct('http://1.2.3.4:8080'), 'sidecar', SIDECAR);
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'sidecar-proxy');
  assert.strictEqual(p.proxyServer, 'http://1.2.3.4:8080');
  assert.strictEqual(p.direct, false);
  assert.strictEqual(p.hasAuth, false);
  assert.strictEqual(p.effectiveMode, 'sidecar');
  assert.strictEqual(p.playwrightProxy, null, 'sidecar 不走 playwright proxy');
});
check('同上 + requireProxy:true → 仍然 ok（有代理就放行）', () => {
  const p = planProxy(acct('http://1.2.3.4:8080'), 'sidecar', { requireProxy: true, authInSidecar: 'switch-chrome' });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'sidecar-proxy');
  assert.strictEqual(p.direct, false);
});
check('裸 1.2.3.4:8080 → hasAuth:false（不会被当成带认证）', () => {
  const p = planProxy(acct('1.2.3.4:8080'), 'sidecar', SIDECAR);
  assert.strictEqual(p.hasAuth, false);
  assert.strictEqual(p.action, 'sidecar-proxy');
  assert.strictEqual(p.proxyServer, 'http://1.2.3.4:8080');
  assert.strictEqual(p.direct, false);
});
check('无认证 + chromium 模式 → sidecar-proxy（名字沿用）+ playwrightProxy', () => {
  const p = planProxy(acct('socks5://1.2.3.4:1080'), 'chromium', SIDECAR);
  assert.strictEqual(p.action, 'sidecar-proxy');
  assert.strictEqual(p.effectiveMode, 'chromium');
  assert.deepStrictEqual(p.playwrightProxy, { server: 'socks5://1.2.3.4:1080' });
  assert.strictEqual(p.direct, false);
});

/* ================================================================== *
 * 4. 有代理、有认证：sidecar 三条路
 * ================================================================== */
console.log('\n=== 带认证代理 × sidecar ===');
check('socks5://u:p@1.2.3.4:1080 + sidecar + 默认 → switch-chrome / chrome / playwrightProxy 带账号密码', () => {
  const p = planProxy(acct('socks5://u:p@1.2.3.4:1080'), 'sidecar', SIDECAR);
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'switch-chrome');
  assert.strictEqual(p.effectiveMode, 'chrome');
  assert.strictEqual(p.direct, false, '切 chrome 是为了保住代理，不是直连');
  assert.deepStrictEqual(p.playwrightProxy, { server: 'socks5://1.2.3.4:1080', username: 'u', password: 'p' });
  assert.strictEqual(p.proxyServer, null, '认证代理不能走 --proxy-server');
  assert.strictEqual(p.hasAuth, true);
});
check("authInSidecar:'error' → ok:false / requires-proxy，绝不启动", () => {
  const p = planProxy(acct('socks5://u:p@1.2.3.4:1080'), 'sidecar', { requireProxy: false, authInSidecar: 'error' });
  assert.strictEqual(p.ok, false);
  assert.strictEqual(p.action, 'requires-proxy');
  assert.strictEqual(p.direct, false);
  assert.strictEqual(p.proxyServer, null);
  assert.strictEqual(p.playwrightProxy, null);
  assert.ok(p.reason.includes('策略=error'), p.reason);
});
check("authInSidecar:'direct' → 显式降级 direct:true（上层必须 warn）", () => {
  const p = planProxy(acct('socks5://u:p@1.2.3.4:1080'), 'sidecar', { requireProxy: false, authInSidecar: 'direct' });
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.action, 'direct');
  assert.strictEqual(p.direct, true);
  assert.strictEqual(p.proxyServer, null);
  assert.strictEqual(p.playwrightProxy, null);
  assert.ok(p.reason.includes('显式降级'), p.reason);
});
check("authInSidecar 传了非法值 → 回落 switch-chrome（不静默直连）", () => {
  for (const bad of ['', 'ignore', 'DIRECT ', undefined, null, 123]) {
    const p = planProxy(acct('http://u:p@1.2.3.4:8080'), 'sidecar', { requireProxy: false, authInSidecar: bad });
    assert.strictEqual(p.action, 'switch-chrome', `authInSidecar=${JSON.stringify(bad)} 应回落 switch-chrome，实际 ${p.action}`);
    assert.strictEqual(p.direct, false);
  }
});
check('带认证 + chrome 模式 → sidecar-proxy + 完整 playwrightProxy', () => {
  const p = planProxy(acct('http://u:p@1.2.3.4:8080'), 'chrome', SIDECAR);
  assert.strictEqual(p.action, 'sidecar-proxy');
  assert.strictEqual(p.effectiveMode, 'chrome');
  assert.deepStrictEqual(p.playwrightProxy, { server: 'http://1.2.3.4:8080', username: 'u', password: 'p' });
  assert.strictEqual(p.direct, false);
});
check('host:port:user:pass 形态 → hasAuth:true，sidecar 下 switch-chrome', () => {
  const p = planProxy(acct('1.2.3.4:9000:usr:pwd'), 'sidecar', SIDECAR);
  assert.strictEqual(p.hasAuth, true);
  assert.strictEqual(p.action, 'switch-chrome');
  assert.strictEqual(p.effectiveMode, 'chrome');
  assert.deepStrictEqual(p.playwrightProxy, { server: 'http://1.2.3.4:9000', username: 'usr', password: 'pwd' });
});
check('user:pass@host:port（无 scheme）→ hasAuth:true，switch-chrome', () => {
  const p = planProxy(acct('user:pass@1.2.3.4:8080'), 'sidecar', SIDECAR);
  assert.strictEqual(p.hasAuth, true);
  assert.strictEqual(p.action, 'switch-chrome');
});

/* ================================================================== *
 * 5. 解析失败 / 真·直连区分（第三道防线）
 * ================================================================== */
console.log('\n=== 解析边界：不能把「配了但解析不出来」当直连 ===');
check('代理串解析不出来 → ok:false 且 reason 不含密码', () => {
  const p = planProxy(acct('http://u:secre tp@1.2.3.4'), 'sidecar', { requireProxy: false, authInSidecar: 'switch-chrome' });
  assert.strictEqual(p.ok, false);
  assert.strictEqual(p.action, 'requires-proxy');
  assert.ok(!p.reason.includes('secre tp'), `reason 泄露了密码: ${p.reason}`);
  assert.ok(p.reason.includes('无法解析'), p.reason);
});
check('host:port:user:pass 的 redact 也不落明文密码', () => {
  const p = planProxy(acct('1.2.3.4:9000:u:p@ss'), 'sidecar', { requireProxy: false, authInSidecar: 'error' });
  assert.strictEqual(p.ok, false);
  assert.ok(!p.reason.includes('p@ss'), p.reason);
});
check('parseProxy 边界记录：裸 IPv6 / 方括号 IPv6 / 缺端口 都返回 null', () => {
  assert.strictEqual(parseProxy('2001:db8::1:8080'), null, '裸 IPv6 不被支持');
  assert.strictEqual(parseProxy('[2001:db8::1]:8080'), null, '方括号 IPv6 不被支持');
  assert.strictEqual(parseProxy('http://1.2.3.4'), null, '缺端口不补 80');
});
check('parseProxy 边界记录：三段 host:port:user → hasAuth:true 但密码为空', () => {
  const p = parseProxy('1.2.3.4:8080:user');
  assert.strictEqual(p.hasAuth, true);
  assert.strictEqual(p.username, 'user');
  assert.strictEqual(p.password, undefined);
});
check('parseProxy 边界记录：socks5h 归一化成 socks5（Playwright 只认 socks5）', () => {
  const p = parseProxy('socks5h://u:p@1.2.3.4:1080');
  assert.strictEqual(p.protocol, 'socks5');
  assert.strictEqual(p.server, 'socks5://1.2.3.4:1080');
  assert.strictEqual(p.hasAuth, true);
  const plan = planProxy(acct('socks5h://u:p@1.2.3.4:1080'), 'sidecar', SIDECAR);
  assert.strictEqual(plan.action, 'switch-chrome', 'socks5h 带认证同样要切 chrome');
});

/* ================================================================== *
 * 6. 配置 + 纯度
 * ================================================================== */
console.log('\n=== config.proxy 默认值 ===');
check('config.proxy.requireForLogin === false（默认不拦，无代理走直连）', () => {
  assert.strictEqual(config.proxy?.requireForLogin, false);
  // 默认不关窗重建：opt-in 开关必须默认关
  assert.strictEqual(config.proxy?.rebuildOnDirectForLogin, false);
});
check("config.proxy.authInSidecar === 'switch-chrome'", () => {
  assert.strictEqual(config.proxy?.authInSidecar, 'switch-chrome');
});
check('config.proxy.requireCheckFresh === false（预留，只读不实现）', () => {
  assert.strictEqual(config.proxy?.requireCheckFresh, false);
});
check('默认参数（不传 opts）等价于 requireProxy:false + switch-chrome', () => {
  const a = planProxy(acct('http://u:p@1.2.3.4:8080'), 'sidecar');
  assert.strictEqual(a.action, 'switch-chrome');
  const b = planProxy(acct(''), 'sidecar');
  assert.strictEqual(b.action, 'direct');
});

console.log('\n=== 纯函数性质 ===');
check('调用前后 account 对象完全未被修改（5 种模式 × 6 种代理）', () => {
  const proxies = ['', 'http://1.2.3.4:8080', 'http://u:p@1.2.3.4:8080', 'socks5://u:p@1.2.3.4:1080', '1.2.3.4:9000:u:p', 'garbage'];
  for (const mode of ['sidecar', 'chrome', 'chromium', 'attach']) {
    for (const proxy of proxies) {
      const a = Object.freeze({ id: 'x', email: 'x@gmail.com', proxy });
      const snapshot = JSON.stringify(a);
      const p = planProxy(a, mode, { requireProxy: true, authInSidecar: 'error' });
      assert.strictEqual(JSON.stringify(a), snapshot, `account 被改: mode=${mode} proxy=${proxy}`);
      assert.ok(p && typeof p.action === 'string');
      // 返回值也必须是纯数据（可安全 JSON 化，进日志/statusDetail）
      assert.doesNotThrow(() => JSON.parse(JSON.stringify(p)), 'plan 应可 JSON 序列化');
    }
  }
});
check('同一输入两次调用结果一致（无隐藏状态）', () => {
  const a = acct('socks5://u:p@1.2.3.4:1080');
  assert.deepStrictEqual(planProxy(a, 'sidecar', SIDECAR), planProxy(a, 'sidecar', SIDECAR));
});
check('返回字段齐全（8 个键）', () => {
  const p = planProxy(acct('http://1.2.3.4:8080'), 'sidecar', SIDECAR);
  for (const k of ['ok', 'proxyServer', 'playwrightProxy', 'effectiveMode', 'action', 'reason', 'hasAuth', 'direct']) {
    assert.ok(k in p, `缺字段 ${k}`);
  }
  assert.strictEqual(Object.keys(p).length, 8, `字段数不对: ${Object.keys(p).join(',')}`);
});
check('未知 browserMode 回落 sidecar（不会因为拼错就偷偷直连）', () => {
  const p = planProxy(acct('http://u:p@1.2.3.4:8080'), 'SIDCAR', SIDECAR);
  assert.strictEqual(p.action, 'switch-chrome');
  assert.strictEqual(p.effectiveMode, 'chrome');
});
check('roxy 模式识别为 roxy-embedded（代理由 Roxy 环境携带，不叠加 Playwright proxy）', () => {
  const p = planProxy(acct('socks5://u:p@149.119.149.77:32282'), 'roxy', SIDECAR);
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.effectiveMode, 'roxy');
  assert.strictEqual(p.action, 'roxy-embedded');
  assert.strictEqual(p.direct, false);
  assert.strictEqual(p.playwrightProxy, null);
  assert.match(p.reason, /Roxy/);
});

/* ---------- 真库守卫 ---------- */
const dbAfter = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;
if (String(dbBefore) !== String(dbAfter)) {
  fail++;
  console.log('\x1b[31m[FAIL]\x1b[0m data/db.json 被改动了');
} else {
  console.log(`\n[OK] data/db.json 未被改动（${dbAfter ? dbAfter.length : 0} 字节）`);
}

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
