// Offline only. Mock fetch and verify request shape, retry and verdict mapping.
import assert from 'node:assert/strict';
import test from 'node:test';

const { LaoshiSms, smsSendReady } = await import('../src/google/laoshi-sms.js');

function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    return handler(calls[calls.length - 1], calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const jsonRes = (status, body, headers = {}) => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body
});

const cli = () => new LaoshiSms({ apiKey: 'smsk_test_x', baseUrl: 'https://redeem.example/api/sms/v1' });

test('smsSendReady: enabled+apiKey+autoSend 三者齐备才接管', () => {
  assert.equal(smsSendReady({ enabled: true, apiKey: 'k' }), true);
  assert.equal(smsSendReady({ enabled: true, apiKey: 'k', autoSend: false }), false);
  assert.equal(smsSendReady({ enabled: false, apiKey: 'k' }), false);
  assert.equal(smsSendReady({ enabled: true, apiKey: '' }), false);
  assert.equal(smsSendReady({}), false);
});

test('createTask: Bearer 头 + request_no + verify_url 优先于 qr_image', async () => {
  const { calls, restore } = mockFetch(() => jsonRes(200, { ok: true, task_id: 'smt_1', state: 'sent', google_result: 'waiting' }));
  try {
    const r = await cli().createTask({ requestNo: 'fg1-r0-s1', verifyUrl: 'https://g.co/verify/TESTOKAY', qrImage: 'AAAA' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task_id, 'smt_1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://redeem.example/api/sms/v1/tasks');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer smsk_test_x');
    assert.equal(calls[0].body.request_no, 'fg1-r0-s1');
    assert.equal(calls[0].body.verify_url, 'https://g.co/verify/TESTOKAY');
    assert.equal(calls[0].body.qr_image, undefined, '有短链时不应再发截图');
  } finally { restore(); }
});

test('createTask: 无短链时退 qr_image', async () => {
  const { calls, restore } = mockFetch(() => jsonRes(200, { ok: true, task_id: 'smt_2' }));
  try {
    await cli().createTask({ requestNo: 'fg1', qrImage: 'QUJD' });
    assert.equal(calls[0].body.qr_image, 'QUJD');
    assert.equal(calls[0].body.verify_url, undefined);
  } finally { restore(); }
});

test('createTask: 429/5xx 按同一请求体重试，4xx 不重试', async () => {
  let n = 0;
  const { calls, restore } = mockFetch(() => {
    n += 1;
    if (n === 1) return jsonRes(429, { ok: false, error_code: 'rate_limited' }, { 'retry-after': '0' });
    if (n === 2) return jsonRes(503, { ok: false, error_code: 'credits_purchasing' }, { 'retry-after': '0' });
    return jsonRes(200, { ok: true, task_id: 'smt_3', state: 'sent' });
  });
  try {
    const r = await cli().createTask({ requestNo: 'fg2', verifyUrl: 'g.co/verify/TESTOKAY' });
    assert.equal(r.body.task_id, 'smt_3');
    assert.equal(calls.length, 3, '429+503 各重试一次后成功');
    assert.deepEqual(calls.map(c => c.body.request_no), ['fg2', 'fg2', 'fg2'], '同一 request_no 重试不重复扣');
  } finally { restore(); }

  const { calls: c2, restore: r2 } = mockFetch(() => jsonRes(402, { ok: false, error_code: 'insufficient_credits' }));
  try {
    const r = await cli().createTask({ requestNo: 'fg3', verifyUrl: 'x' });
    assert.equal(r.status, 402);
    assert.equal(r.body.error_code, 'insufficient_credits');
    assert.equal(c2.length, 1, '402 不重试');
  } finally { r2(); }
});

test('resendTask: 打 /tasks/{id}/resend 携带新码', async () => {
  const { calls, restore } = mockFetch(() => jsonRes(200, { ok: true, task_id: 'smt_9', state: 'sent', send_attempts: 2 }));
  try {
    const r = await cli().resendTask('smt_9', { verifyUrl: 'https://g.co/verify/NEWCODE' });
    assert.equal(r.status, 200);
    assert.equal(calls[0].url, 'https://redeem.example/api/sms/v1/tasks/smt_9/resend');
    assert.equal(calls[0].body.verify_url, 'https://g.co/verify/NEWCODE');
  } finally { restore(); }
});

test('getTask/balance: GET 不带 body，返回原样透传', async () => {
  const { calls, restore } = mockFetch(({ url }) => {
    if (url.endsWith('/balance')) return jsonRes(200, { ok: true, available: 6, used: 14, total: 20 });
    return jsonRes(200, { ok: true, task_id: 'smt_7', state: 'sent', google_result: 'verified' });
  });
  try {
    const t = await cli().getTask('smt_7');
    assert.equal(t.body.google_result, 'verified');
    const b = await cli().balance();
    assert.equal(b.body.available, 6);
    assert.ok(calls.every(c => c.init.body === undefined), 'GET 请求不应带 body');
  } finally { restore(); }
});

test('网络异常重试后仍失败 → status 0 + network_error', async () => {
  const { calls, restore } = mockFetch(() => { throw new Error('ECONNRESET'); });
  try {
    const c = new LaoshiSms({ apiKey: 'k', baseUrl: 'https://x' });
    const r = await c.call('POST', '/tasks', { request_no: 'fg9', verify_url: 'x' }, { retries: 2 });
    assert.equal(r.status, 0);
    assert.equal(r.body.error_code, 'network_error');
    assert.equal(calls.length, 3, '首发 + 2 次重试');
  } finally { restore(); }
});
