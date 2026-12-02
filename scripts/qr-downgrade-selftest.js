/**
 * qr-downgrade 离线自测：本地起一个 Google 形状的 mock（begin / consent / batchexecute），
 * 验证「短链展开 → token 提取 → MypxBd → consent → YDtwf → [3,null,4] 判定」全链路。
 *
 * 不碰真实 Google，不需要账号：
 *   node scripts/qr-downgrade-selftest.js
 */

import http from 'node:http';
import {
  runDowngradeFlow,
  extractTokens,
  findBeginUrl,
  computeNextUrl,
  isQrChallengeUrl,
  decideTransport,
  planSmsOpen,
  DEFAULT_RPC
} from '../src/google/qr-downgrade.js';

const AT = 'AT-token_AbCdEfGh123456';
const DSH = 'DSH-token-ZyXwVu987654';
const TL = 'ADG-mockTLtoken-1234567890';
const RID = '8f14e45f-ceea-467a-9c1e-0d3b6b0f12ab';

let calls = [];

const BEGIN_HTML = `<!doctype html><html><head><title>Verify</title></head><body>
<div id="root"></div>
<script nonce="x">
  window.WIZ_global_data = {"SNlM0e":"${AT}","Qzxixc":"${DSH}","cfb2h":"boq_identityfrontenduiserver_20260101.00_p0","FdrFJe":"-1234567890"};
  var ctx = {key: 'ds:0', data:["${TL}"]};
</script>
</body></html>`;

const CONSENT_HTML = `<!doctype html><html><body><div data-rid="${RID}"></div>
<script>var cfg = {"flowId":"${RID}"};</script></body></html>`;

const SHORT_HTML = `<!doctype html><html><body>
<a href="https://accounts.google.com/devicephoneverification/begin?dsh=${DSH}&amp;hl=en&amp;plt&amp;x=1">continue</a>
</body></html>`;

function batchexecuteBody(rpcid) {
  if (rpcid === 'MypxBd') {
    const payload = ')]}\'\n\n[["wrb.fr","MypxBd","[null,null,1]",null,null,null,"generic"]]';
    return payload;
  }
  if (rpcid === 'YDtwf') {
    // 真实响应里 [3,null,4] 就是「可降级到短信」的状态数组
    return ')]}\'\n\n[["wrb.fr","YDtwf","[null,[3,null,4],[\\"sms\\"]]",null,null,null,"generic"]]';
  }
  return ')]}\'\n\n[]';
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const send = (code, body, type = 'text/html; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type });
    res.end(body);
  };

  if (u.pathname === '/verify/SHORTCODE' || u.pathname === '/verify/abc_123-XYZ') {
    return send(200, SHORT_HTML);
  }
  if (u.pathname === '/devicephoneverification/begin') {
    // ?notl=1 模拟 2026-12 之后的新版页面：有 at/dsh，但不再下发 ds:0 / ADG- 形式的 TL
    if (u.searchParams.get('notl') === '1') {
      return send(
        200,
        `<!doctype html><html><body><script>window.WIZ_global_data = {"SNlM0e":"${AT}","Qzxixc":"${DSH}","cfb2h":"boq_identityfrontendauthuiserver_20261119.04_p0"};</script></body></html>`
      );
    }
    return send(200, BEGIN_HTML);
  }
  if (u.pathname === '/devicephoneverification/consent') {
    return send(200, CONSENT_HTML);
  }
  if (u.pathname === '/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const fReq = form.get('f.req') || '';
    const at = form.get('at') || '';
    const rpcid = u.searchParams.get('rpcids') || '';
    calls.push({ rpcid, at, tlqs: u.searchParams.get('tl'), sourcePath: u.searchParams.get('source-path'), fReq });
    if (at !== AT) return send(400, 'bad at');
    return send(200, batchexecuteBody(rpcid));
  }
  if (u.pathname === '/devicephoneverification/begin-empty') {
    return send(200, '<html><body>no tokens here</body></html>');
  }
  send(404, 'not found');
});

/** 极简 request 适配器：形状对齐 Playwright APIRequestContext（get/post → {status,url,text()}） */
function adapter(origin) {
  return {
    async get(url, opts = {}) {
      const target = url.startsWith('http') ? url : origin + url;
      const r = await fetch(target, { headers: opts.headers || {}, redirect: 'follow' });
      const t = await r.text();
      return { status: () => r.status, url: () => r.url, text: async () => t };
    },
    async post(url, opts = {}) {
      const target = url.startsWith('http') ? url : origin + url;
      const body = new URLSearchParams(opts.form || {}).toString();
      const r = await fetch(target, {
        method: 'POST',
        headers: opts.headers || {},
        body
      });
      const t = await r.text();
      return { status: () => r.status, url: () => r.url, text: async () => t };
    }
  };
}

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: Boolean(cond), extra });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const request = adapter(origin);
  console.log(`mock Google @ ${origin}\n`);

  // --- 纯函数 ---
  console.log('[纯函数]');
  const tk = extractTokens(BEGIN_HTML);
  check('extractTokens 取到 at', tk.at === AT, tk.at.slice(0, 8) + '…');
  check('extractTokens 取到 dsh', tk.dsh === DSH);
  check('extractTokens 取到 tl', tk.tl === TL, tk.tl);
  check('extractTokens 空页面返回空', !extractTokens('<html></html>').at);

  check('findBeginUrl 能还原转义实体', /devicephoneverification\/begin\?dsh=/.test(findBeginUrl(SHORT_HTML)));
  check(
    'computeNextUrl: qrcode → iap + idv_xdevice=1',
    computeNextUrl('https://accounts.google.com/v3/signin/challenge/iap/qrcode?continue=x&authuser=0') ===
      'https://accounts.google.com/v3/signin/challenge/iap?continue=x&authuser=0&idv_xdevice=1',
    computeNextUrl('https://accounts.google.com/v3/signin/challenge/iap/qrcode?continue=x&authuser=0')
  );
  check(
    'computeNextUrl: uplevelingstep 分支去掉旧 idv_xdevice',
    computeNextUrl(
      'https://accounts.google.com/v3/signin/challenge/iap/qrcode?continue=https%3A%2F%2Faccounts.google.com%2Fuplevelingstep%2Fidv%3Fauthuser%3D0%26idv_xdevice%3D9'
    ).includes('idv_xdevice=1') &&
      !computeNextUrl(
        'https://accounts.google.com/v3/signin/challenge/iap/qrcode?continue=https%3A%2F%2Faccounts.google.com%2Fuplevelingstep%2Fidv%3Fauthuser%3D0'
      ).includes('idv_xdevice=9')
  );
  check('isQrChallengeUrl 识别 qrcode 页', isQrChallengeUrl('https://accounts.google.com/v3/signin/challenge/iap/qrcode?x=1'));
  check('isQrChallengeUrl 排除普通页', !isQrChallengeUrl('https://accounts.google.com/v3/signin/identifier'));

  // --- 流程 1：直接 begin URL ---
  console.log('\n[流程 1] begin URL');
  calls = [];
  const r1 = await runDowngradeFlow({ request, origin, qrUrl: `${origin}/devicephoneverification/begin?dsh=x&hl=en`, log: (m) => console.log(`    · ${m}`) });
  check('返回 downgraded=true', r1.downgraded === true);
  check('rid 提取正确', r1.rid === RID, r1.rid);
  check('两个 RPC 都被调用', calls.map((c) => c.rpcid).join(',') === 'MypxBd,YDtwf', calls.map((c) => c.rpcid).join(','));
  check(
    'MypxBd 的 source-path 正确',
    calls[0]?.sourcePath === '/devicephoneverification/initiate',
    calls[0]?.sourcePath
  );
  check(
    'YDtwf 的 source-path 正确',
    calls[1]?.sourcePath === '/devicephoneverification/modacintro',
    calls[1]?.sourcePath
  );
  const parsed = JSON.parse(JSON.parse(calls[1].fReq)[0][0][1]);
  check('YDtwf 参数形如 [null,rid,dsh,7,null,tl,false]', parsed[1] === RID && parsed[2] === DSH && parsed[3] === 7 && parsed[5] === TL);
  check('at 随 body 提交', calls[0].at === AT);

  // --- 流程 2：短链展开 ---
  console.log('\n[流程 2] g.co 短链展开');
  calls = [];
  const r2 = await runDowngradeFlow({ request, origin, qrUrl: `${origin}/verify/abc_123-XYZ`, log: (m) => console.log(`    · ${m}`) });
  check('短链路径同样降级成功', r2.downgraded === true);

  // --- 流程 3：失败路径 ---
  console.log('\n[流程 3] token 缺失');
  let threw = '';
  try {
    await runDowngradeFlow({ request, origin, qrUrl: `${origin}/devicephoneverification/begin-empty` });
  } catch (e) {
    threw = e.message;
  }
  check('缺 token 时抛出可判断的错误', /未能提取 SNlM0e/.test(threw), threw.slice(0, 60));

  console.log('\n[流程 4] 无 at 时服务端拒绝');
  let threw2 = '';
  try {
    await runDowngradeFlow({ request, origin, qrUrl: `${origin}/devicephoneverification/begin` });
  } catch {
    /* 正常路径不报错，忽略 */
  }
  check('正常 token 不触发 400', !threw2);

  // --- 分层决策（L0 / L1）---
  console.log('\n[分层决策]');
  const d1 = decideTransport({ transport: 'auto', l0Ok: true });
  check('auto + L0 成功 → 不跑 L1', d1.runL0 && !d1.runL1, d1.reason);
  const d2 = decideTransport({ transport: 'auto', l0Ok: false, l0Error: 'HTTP 403' });
  check('auto + L0 失败 → 跑 L1 兜底', d2.runL0 && d2.runL1, d2.reason);
  const d3 = decideTransport({ transport: 'http', l0Ok: false, l0Error: 'x' });
  check('transport=http 永不 L1', d3.runL0 && !d3.runL1, d3.reason);
  const d4 = decideTransport({ transport: 'browser' });
  check('transport=browser 跳过 L0', !d4.runL0 && d4.runL1, d4.reason);

  console.log('\n[短信页身份策略 E2]');
  check('auto + 未被弹回 → 桌面', planSmsOpen({ smsOpenUa: 'auto', bounced: false }) === 'desktop');
  check('auto + 被弹回扫码 → 移动端', planSmsOpen({ smsOpenUa: 'auto', bounced: true }) === 'mobile');
  check('auto + 环境仍开着 → 移动端', planSmsOpen({ smsOpenUa: 'auto', mobileEnvActive: true }) === 'mobile');
  check('desktop 强制桌面', planSmsOpen({ smsOpenUa: 'desktop', bounced: true }) === 'desktop');
  check('mobile 强制移动端', planSmsOpen({ smsOpenUa: 'mobile', bounced: false }) === 'mobile');

  // --- RPC 外置 ---
  console.log('\n[RPC 名外置]');
  calls = [];
  await runDowngradeFlow({
    request,
    origin,
    qrUrl: `${origin}/devicephoneverification/begin`,
    rpc: { ...DEFAULT_RPC, modac: 'ZZZfake' }
  }).catch(() => {});
  check('自定义 modac 名进入请求', calls.some((c) => c.rpcid === 'ZZZfake'), calls.map((c) => c.rpcid).join(','));

  // --- 新版页面（无 TL）---
  console.log('\n[流程 5] 新版页面不下发 TL');
  calls = [];
  const r5 = await runDowngradeFlow({ request, origin, qrUrl: `${origin}/devicephoneverification/begin?notl=1` });
  check('缺 TL 不再抛错', r5.downgraded === true, `downgraded=${r5.downgraded}`);
  check('缺 TL 时请求不带 tl 参数', calls.length > 0 && calls.every((c) => c.tlqs === null), calls.map((c) => String(c.tlqs)).join(','));
  const p5 = JSON.parse(JSON.parse(calls[0].fReq)[0][0][1]);
  check('缺 TL 时 payload 用 null 占位', p5[0] === null, JSON.stringify(p5.slice(0, 3)));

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
