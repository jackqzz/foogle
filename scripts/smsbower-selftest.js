/**
 * SMSBower 客户端离线自测：本地 mock 一个 handler_api.php，覆盖全部动作与错误码。
 *   node scripts/smsbower-selftest.js
 */

import http from 'node:http';
import { SmsBower, SmsError } from '../src/google/smsbower.js';

const KEY = 'TESTKEY1234567890abcdef';
const CALLS = [];
let statusPlan = ['STATUS_WAIT_CODE', 'STATUS_WAIT_CODE', 'STATUS_OK:654321'];
let counter = 0;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const action = u.searchParams.get('action');
  const apiKey = u.searchParams.get('api_key');
  CALLS.push({ action, apiKey, params: Object.fromEntries(u.searchParams) });

  const send = (body, code = 200) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(body);
  };

  if (apiKey !== KEY) return send('BAD_KEY');
  if (action === 'getBalance') return send('ACCESS_BALANCE:12.34');
  if (action === 'getNumber') {
    const service = u.searchParams.get('service');
    if (service === 'nope') return send('BAD_SERVICE');
    if (u.searchParams.get('country') === '999') return send('NO_NUMBERS');
    return send('ACCESS_NUMBER:123456:79991234567');
  }
  if (action === 'getStatus') {
    const id = u.searchParams.get('id');
    if (id === '0') return send('NO_ACTIVATION');
    if (id === '999') return send('STATUS_CANCEL');
    const next = statusPlan.length > 1 ? statusPlan.shift() : statusPlan[0];
    return send(next);
  }
  if (action === 'setStatus') {
    const st = u.searchParams.get('status');
    if (st === '8' && u.searchParams.get('id') === 'early') return send('EARLY_CANCEL_DENIED');
    if (st === '1') return send('ACCESS_READY');
    if (st === '3') return send('ACCESS_RETRY_GET');
    if (st === '6') return send('ACCESS_ACTIVATION');
    if (st === '8') return send('ACCESS_CANCEL');
    return send('BAD_STATUS');
  }
  if (action === 'getPrices') {
    return send(JSON.stringify({ 0: { go: { cost: 0.35, count: 1200 } } }));
  }
  if (action === 'getServicesList') {
    return send(JSON.stringify({ status: 'success', services: [{ code: 'go', name: 'Google' }] }));
  }
  return send('BAD_ACTION');
});

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/stubs/handler_api.php`;
  const logs = [];
  const cli = new SmsBower({ apiKey: KEY, baseUrl, service: 'go', country: 0, log: (m) => logs.push(m) });

  console.log('\n[基础动作]');
  check('余额解析', (await cli.balance()) === 12.34);
  const n = await cli.getNumber();
  check('取号解析出 id 与号码', n.id === '123456' && n.phone === '79991234567', `${n.id}/${n.phone}`);
  const last = CALLS.at(-1);
  check('取号带 service/country', last.params.service === 'go' && last.params.country === '0', JSON.stringify(last.params));
  const svc = await cli.services();
  check('服务列表解析', svc[0]?.code === 'go', JSON.stringify(svc));
  const pr = await cli.prices();
  check('价格 JSON 解析', pr['0']?.go?.cost === 0.35);

  console.log('\n[错误码归一]');
  let e1;
  try {
    await new SmsBower({ apiKey: 'WRONG', baseUrl }).balance();
  } catch (e) {
    e1 = e;
  }
  check('BAD_KEY → SmsError', e1 instanceof SmsError && e1.code === 'BAD_KEY', e1?.code);
  let e2;
  try {
    await cli.getNumber({ service: 'nope' });
  } catch (e) {
    e2 = e;
  }
  check('BAD_SERVICE → SmsError', e2?.code === 'BAD_SERVICE', e2?.code);
  let e3;
  try {
    await cli.getNumber({ country: 999 });
  } catch (e) {
    e3 = e;
  }
  check('NO_NUMBERS → SmsError', e3?.code === 'NO_NUMBERS', e3?.code);
  let e4;
  try {
    await cli.getStatus('0');
  } catch (e) {
    e4 = e;
  }
  check('NO_ACTIVATION → SmsError', e4?.code === 'NO_ACTIVATION', e4?.code);

  console.log('\n[状态机]');
  counter = 0;
  statusPlan = ['STATUS_WAIT_CODE', 'STATUS_WAIT_RETRY:111111', 'STATUS_OK:222222'];
  const ticks = [];
  const w = await cli.waitCode('123456', { timeoutMs: 20000, intervalMs: 10, onTick: (s, i) => ticks.push(`${i}:${s.state}`) });
  check('轮询到码', w.ok && w.code === '222222', `${w.state}/${w.code} 用了 ${w.attempts} 次`);
  check('onTick 收到 wait→retry→ok', ticks.join(',') === '1:wait,2:retry,3:ok', ticks.join(','));

  statusPlan = ['STATUS_CANCEL'];
  const w2 = await cli.waitCode('999', { timeoutMs: 500, intervalMs: 10 });
  check('STATUS_CANCEL → 取消', !w2.ok && w2.state === 'cancel', w2.state);

  statusPlan = ['STATUS_WAIT_CODE'];
  const w3 = await cli.waitCode('123456', { timeoutMs: 80, intervalMs: 10 });
  check('超时退出', !w3.ok && w3.state === 'timeout', w3.state);

  statusPlan = ['STATUS_WAIT_CODE'];
  const w4 = await cli.waitCode('0', { timeoutMs: 500, intervalMs: 10 });
  check('激活不存在 → gone', !w4.ok && w4.state === 'gone', w4.state);

  console.log('\n[状态修改]');
  check('6 完成', (await cli.complete('123456')).state === 'activation');
  check('1 就绪', (await cli.ready_('123456')).state === 'ready');
  check('3 重发', (await cli.retry('123456')).state === 'retry_get');
  check('8 取消', (await cli.cancel('123456')).state === 'cancel');
  let e5;
  try {
    await cli.cancel('early');
  } catch (e) {
    e5 = e;
  }
  check('EARLY_CANCEL_DENIED → SmsError', e5?.code === 'EARLY_CANCEL_DENIED', e5?.code);
  const ok = await cli.safeCancel('early');
  check('safeCancel 吞掉异常', ok === false);

  console.log('\n[凭据卫生]');
  const leaked = logs.some((l) => l.includes(KEY));
  check('日志不含明文 api_key', !leaked);
  check('日志带掩码', logs.some((l) => l.includes('TEST***cdef')), logs[0]?.slice(0, 80));

  console.log('\n[未配置 key]');
  const none = new SmsBower({ apiKey: '', baseUrl });
  let e6;
  try {
    await none.balance();
  } catch (e) {
    e6 = e;
  }
  check('无 key 时抛 NO_KEY', e6?.code === 'NO_KEY', e6?.code);

  console.log('\n[早取消窗口 / 资金安全]');
  const os = await import('node:os');
  const fsm = await import('node:fs');
  const pendingFile = `${os.tmpdir()}/smb-pending-${Date.now()}.json`;
  const cli2 = new SmsBower({ apiKey: KEY, baseUrl, pendingFile, minAgeMs: 120000, log: () => {} });
  CALLS.length = 0;
  const d = await cli2.cancelRespectingWindow('888', { createdAt: Date.now(), minAgeMs: 120000 });
  check('未满 2 分钟 → 排队不调接口', d.deferred === true && !CALLS.some((c) => c.action === 'setStatus'));
  check('待取消已落盘', fsm.existsSync(pendingFile), pendingFile);
  const d2 = await cli2.cancelRespectingWindow('889', { createdAt: Date.now() - 200000, minAgeMs: 120000 });
  check('已过窗口 → 立即取消', d2.ok === true, JSON.stringify(d2));
  const reloaded = new SmsBower({ apiKey: KEY, baseUrl, pendingFile, minAgeMs: 120000, log: () => {} });
  check('重启后能恢复待取消队列', reloaded.pendingCancel.has('888'), [...reloaded.pendingCancel.keys()].join(','));
  fsm.rmSync(pendingFile, { force: true });

  server.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${bad.length === 0 ? '全部通过' : `${bad.length} 项失败`}: ${results.length - bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('自测异常:', e);
  server.close();
  process.exit(1);
});
