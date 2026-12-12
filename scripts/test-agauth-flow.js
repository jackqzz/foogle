import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foogle-agauth-'));
process.env.GUGUGAGA_DB = path.join(tmpDir, 'db.json');
fs.writeFileSync(process.env.GUGUGAGA_DB, JSON.stringify({
  version: 2,
  seq: 1,
  accounts: {
    pooled: { id: 'pooled', email: 'pooled@example.test', role: 'child', proxy: '', poolContainerId: 'pool1' }
  },
  proxies: {},
  poolContainers: {
    pool1: { id: 'pool1', proxy: 'socks5://user:pass@10.9.9.9:1080' }
  }
}));

const { config } = await import('../src/config.js');
config.artifactsDir = path.join(tmpDir, 'artifacts');

const { isHttpResponseComplete, buildAuthUrl, proxiesFor, verifyTokenEmail, probeAntigravityRequest } = await import('../src/google/antigravity.js');
const { effectiveProxyOf } = await import('../src/store.js');
const { extractCode, sanitizeUrl, authorizeAntigravity } = await import('../src/google/agauth.js');

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('buildAuthUrl locks hl=en and passes login_hint + authuser to bypass accountchooser', () => {
  const u = new URL(buildAuthUrl('st1', { authuser: 8, loginHint: 'nchu02600@gmail.com' }));
  assert.equal(u.searchParams.get('hl'), 'en');
  assert.equal(u.searchParams.get('login_hint'), 'nchu02600@gmail.com');
  assert.equal(u.searchParams.get('authuser'), '8');
});

test('proxiesFor resolves pooled child egress from its pool container', () => {
  const acc = { id: 'pooled', email: 'pooled@example.test', role: 'child', proxy: '', poolContainerId: 'pool1' };
  assert.equal(effectiveProxyOf(acc), 'socks5://user:pass@10.9.9.9:1080');
  assert.equal(proxiesFor(acc).exit?.host, '10.9.9.9');
  assert.equal(proxiesFor(acc).exit?.port, 1080);
});

test('token network layer reports missing egress explicitly instead of null.host', async () => {
  const oldUpstream = config.proxy?.upstream;
  if (config.proxy) config.proxy.upstream = '';
  try {
    const r = await verifyTokenEmail('dummy', { id: 'no-proxy', email: 'noproxy@example.test', proxy: '' });
    assert.equal(r.ok, false);
    assert.match(r.error || '', /未配置可用代理出口/);
    assert.doesNotMatch(r.error || '', /reading 'host'/);
  } finally {
    if (config.proxy) config.proxy.upstream = oldUpstream;
  }
});

test('probeAntigravityRequest captures HTTP and network error messages per attempt', async () => {
  const unauth = await probeAntigravityRequest({ email: 'none@example.test' });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.stage, 'auth');
  assert.match(unauth.error, /未授权/);

  const acc = { email: 'req@example.test', proxy: 'socks5://u:p@127.0.0.1:1080', agy: { refreshToken: 'RT_TEST' } };
  const denied = await probeAntigravityRequest(acc, {
    refresh: async () => ({ ok: true, status: 200, accessToken: 'AT_TEST' }),
    post: async (host) => ({
      status: 403,
      text: `{"error":{"message":"validation_required on ${host}"}}`,
      json: { error: { message: `validation_required on ${host}` } }
    })
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.stage, 'generateContent');
  assert.equal(denied.attempts.length, 3); // refresh + daily + prod
  assert.equal(denied.attempts[0].step, 'refresh');
  assert.match(denied.error, /validation_required/);

  const networkFail = await probeAntigravityRequest(acc, {
    refresh: async () => ({ ok: true, status: 200, accessToken: 'AT_TEST' }),
    post: async () => { throw new Error('SOCKS5 握手失败: ECONNREFUSED'); }
  });
  assert.equal(networkFail.ok, false);
  assert.match(networkFail.error, /ECONNREFUSED/);
  assert.equal(networkFail.attempts.filter((x) => x.step === 'generateContent').length, 2);
});

test('probeAntigravityRequest reports success when any inference endpoint accepts the request', async () => {
  const acc = { email: 'req@example.test', proxy: 'socks5://u:p@127.0.0.1:1080', agy: { refreshToken: 'RT_TEST' } };
  let calls = 0;
  let sentPayload = null;
  const r = await probeAntigravityRequest(acc, {
    project: 'aicode-consumers',
    refresh: async () => ({ ok: true, status: 200, accessToken: 'AT_TEST' }),
    post: async (host, path, headers, payload) => {
      calls++;
      sentPayload = payload;
      if (calls === 1) throw new Error('daily timeout');
      return { status: 200, text: '{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}', json: { candidates: [] } };
    }
  });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.attempts.length, 3);
  assert.equal(sentPayload.project, 'aicode-consumers');
  assert.match(r.detail, /请求成功/);
});

test('probeAntigravityRequest treats HTTP 429 quota as success (request reached data plane)', async () => {
  const acc = { email: 'req@example.test', proxy: 'socks5://u:p@127.0.0.1:1080', agy: { refreshToken: 'RT_TEST' } };
  const r = await probeAntigravityRequest(acc, {
    refresh: async () => ({ ok: true, status: 200, accessToken: 'AT_TEST' }),
    post: async () => ({
      status: 429,
      text: '{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}',
      json: { error: { message: 'Resource has been exhausted (e.g. check quota).' } }
    })
  });
  assert.equal(r.ok, true);
  assert.equal(r.status, 429);
  assert.equal(r.state, 'clean');
  assert.match(r.detail, /配额耗尽/);
});

test('isHttpResponseComplete detects exact Content-Length and chunked end without false positives', () => {
  assert.equal(isHttpResponseComplete('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n12345'), false);
  assert.equal(isHttpResponseComplete('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n12345'), true);

  // chunk 内嵌 "0\r\n\r\n" 字面量时绝不能提前截断（字节长度尚未走完）
  const embedded = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\na\r\n120\r\n\r\n890\r\n';
  assert.equal(isHttpResponseComplete(embedded), false);
  assert.equal(isHttpResponseComplete(embedded + '0\r\n\r\n'), true);
});

test('sanitizeUrl redacts OAuth code/state/tokens while keeping protocol diagnostic params', () => {
  const clean = sanitizeUrl('http://localhost:51121/oauth-callback?code=4/0ASecretCodeXYZ&state=deadbeef1234&authuser=2');
  assert.doesNotMatch(clean, /4\/0ASecretCodeXYZ/);
  assert.doesNotMatch(clean, /deadbeef1234/);
  assert.match(clean, /code=\[REDACTED\]/);
  assert.match(clean, /authuser=2/);
});

test('extractCode parses callback code and ignores unrelated URLs', () => {
  assert.equal(extractCode('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'), null);
  assert.deepEqual(extractCode('http://localhost:51121/oauth-callback?code=abc&state=s1'), {
    code: 'abc',
    state: 's1',
    error: null
  });
});

test('authorizeAntigravity intercepts localhost callback in milliseconds via page.route and records redacted telemetry', async () => {
  let routeFn = null;
  let curUrl = 'about:blank';
  let fulfilledStatus = 0;
  let evalCount = 0;
  const bus = new EventEmitter();

  const mockPage = {
    url: () => curUrl,
    on: (ev, fn) => bus.on(ev, fn),
    off: (ev, fn) => bus.off(ev, fn),
    async route(_pat, fn) { routeFn = fn; },
    async unroute() { routeFn = null; },
    async goto(u) {
      curUrl = u;
      bus.emit('request', { url: () => u, method: () => 'GET', resourceType: () => 'document' });
      bus.emit('response', { url: () => u, status: () => 200, headers: () => ({}) });
    },
    async evaluate(_fn, arg) {
      evalCount++;
      assert.equal(arg.email, 'childone@gmail.com');
      // 模拟纯 JS 点击 #submit_approve_access 后 Google POST 表单并 302 到 localhost:51121
      const stateParam = new URL(curUrl).searchParams.get('state');
      bus.emit('request', {
        url: () => 'https://accounts.google.com/signin/oauth/legacy/approval?authuser=1',
        method: () => 'POST',
        resourceType: () => 'document',
        postData: () => 'submit_access=true&state_wrapper=xyz'
      });
      const cbUrl = `http://localhost:51121/oauth-callback?code=SECRET_OAUTH_CODE_999&state=${stateParam}`;
      setTimeout(async () => {
        bus.emit('request', { url: () => cbUrl, method: () => 'GET', resourceType: () => 'document' });
        if (routeFn) {
          await routeFn({
            request: () => ({ url: () => cbUrl }),
            fulfill: async ({ status }) => { fulfilledStatus = status; curUrl = cbUrl; }
          });
        }
      }, 5);
      return { step: 'approve_submit', detail: '#submit_approve_access', url: curUrl };
    }
  };

  const t0 = Date.now();
  const res = await authorizeAntigravity(
    { id: 'c1', email: 'childone@gmail.com' },
    mockPage,
    {
      authuser: 1,
      timeoutMs: 5000,
      exchange: async (code) => {
        assert.equal(code, 'SECRET_OAUTH_CODE_999');
        return { ok: true, status: 200, ms: 12, accessToken: 'AT_SECRET_1', refreshToken: 'RT_SECRET_1', expiresIn: 3600 };
      },
      // Gmail 点号不同（child.one vs childone）也应判为同一账号放行
      verifyEmail: async (at) => {
        assert.equal(at, 'AT_SECRET_1');
        return { ok: true, status: 200, ms: 8, email: 'child.one@gmail.com' };
      }
    }
  );
  const elapsed = Date.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(res.refreshToken, 'RT_SECRET_1');
  assert.ok(elapsed < 500, `回调截获与全链收口应毫秒级完成，实测 ${elapsed}ms`);
  assert.equal(fulfilledStatus, 200, 'page.route 应本地直接回填 200 避免 ERR_CONNECTION_REFUSED');
  assert.equal(evalCount, 1);
  assert.ok(res.telemetry);
  assert.equal(res.telemetry.browserRequests, 3);
  assert.equal(res.telemetry.oauthPosts, 1);
  assert.equal(res.telemetry.nodeCalls.length, 2);
  assert.deepEqual(res.telemetry.jsActions, ['approve_submit(#submit_approve_access)']);
  assert.ok(res.telemetry.traceFile, '应生成脱敏调用轨迹文件');

  const rawTrace = fs.readFileSync(path.resolve(res.telemetry.traceFile), 'utf8');
  assert.doesNotMatch(rawTrace, /SECRET_OAUTH_CODE_999/, '轨迹文件绝不能泄露明文授权码');
  assert.doesNotMatch(rawTrace, /RT_SECRET_1/, '轨迹文件绝不能泄露 refresh_token');
  assert.doesNotMatch(rawTrace, /AT_SECRET_1/, '轨迹文件绝不能泄露 access_token');

  // 串号拒存测试：userinfo 返回别的邮箱必须拒存
  const mixRes = await authorizeAntigravity(
    { id: 'c1', email: 'childone@gmail.com' },
    mockPage,
    {
      authuser: 1,
      timeoutMs: 5000,
      exchange: async () => ({ ok: true, status: 200, ms: 10, accessToken: 'AT_2', refreshToken: 'RT_WRONG' }),
      verifyEmail: async () => ({ ok: true, status: 200, ms: 9, email: 'wrong.master@gmail.com' })
    }
  );
  assert.equal(mixRes.ok, false);
  assert.equal(mixRes.refreshToken, undefined);
  assert.match(mixRes.detail, /串号/);
});
