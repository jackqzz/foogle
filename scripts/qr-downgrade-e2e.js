/**
 * L0 / L1 编排的端到端验证（真 Chromium + 本地 mock Google）。
 *
 * 验证的是一条完整的接入契约，不是某个函数：
 *   A. L0 成功 → stage=L0、全程不碰浏览器 UA、finalize 幂等
 *   B. L0 失败 → 自动切 L1、页面内 XHR 带 iPad UA 且无 sec-ch-ua、finalize 后环境完全还原
 *
 *   node scripts/qr-downgrade-e2e.js
 */

import http from 'node:http';
import { loadPlaywright } from '../src/pw.js';
import { downgradeQr, IPAD_MINI_UA } from '../src/google/qr-downgrade.js';

const AT = 'AT-e2e-token-1234567890';
const DSH = 'DSH-e2e-handle-abcdef';
const TL = 'ADG-e2eTL-0987654321';
const RID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';

const BEGIN_HTML = `<!doctype html><html><body><div id="root"></div>
<script>window.WIZ_global_data = {"SNlM0e":"${AT}","Qzxixc":"${DSH}"};
var ctx = {key: 'ds:0', data:["${TL}"]};</script></body></html>`;
const CONSENT_HTML = `<!doctype html><html><body><div data-rid="${RID}"></div></body></html>`;
const PAGE_HTML = `<!doctype html><html><body><h1>challenge</h1><p>scan or verify</p></body></html>`;

let failBatchexecute = 0;
let calls = [];
let lastHeaders = {};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const send = (code, body, type = 'text/html; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type });
    res.end(body);
  };

  if (u.pathname === '/devicephoneverification/begin') return send(200, BEGIN_HTML);
  if (u.pathname === '/devicephoneverification/consent') return send(200, CONSENT_HTML);

  if (u.pathname === '/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute') {
    let raw = '';
    for await (const c of req) raw += c;
    const form = new URLSearchParams(raw);
    const rpcid = u.searchParams.get('rpcids') || '';
    lastHeaders = req.headers;
    calls.push({
      rpcid,
      ua: req.headers['user-agent'] || '',
      ch: Object.keys(req.headers).filter((k) => k.toLowerCase().startsWith('sec-ch-ua')),
      via: /iPad/.test(req.headers['user-agent'] || '') ? 'ipad' : 'desktop'
    });
    if (failBatchexecute > 0) {
      failBatchexecute--;
      return send(500, 'mock failure');
    }
    if (form.get('at') !== AT) return send(400, 'bad at');
    if (rpcid === 'MypxBd') return send(200, ')]}\'\n\n[["wrb.fr","MypxBd","[null,null,1]",null,null,null,"generic"]]');
    if (rpcid === 'YDtwf') return send(200, ')]}\'\n\n[["wrb.fr","YDtwf","[null,[3,null,4]]",null,null,null,"generic"]]');
    return send(200, ')]}\'\n\n[]');
  }

  // 兜底：所有页面（包括跳转后的短信页）都返回挑战页
  return send(200, PAGE_HTML);
});

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const qrUrl = `${origin}/devicephoneverification/begin?dsh=${DSH}&hl=en`;

  const { chromium } = await loadPlaywright();
  let browser;
  let context;
  try {
    context = await chromium.launchPersistentContext('', { channel: 'chrome', headless: true });
  } catch {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  }
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const desktopUa = await page.evaluate(() => navigator.userAgent);

  // ---------- A: L0 成功 ----------
  console.log('\n[A] L0 成功路径');
  calls = [];
  failBatchexecute = 0;
  const a = await downgradeQr(page, context, {}, {
    origin,
    qrUrl,
    transport: 'auto',
    smsOpenUa: 'desktop',
    holdEnvUntil: 'navigate',
    origins: [origin]
  });
  check('stage = L0', a.stage === 'L0', a.stage);
  check('降级成功', a.downgraded === true);
  check('rid 正确', a.rid === RID, a.rid);
  check('L0 请求带 iPad UA', calls.length > 0 && calls.every((c) => c.via === 'ipad'), calls.map((c) => c.rpcid).join(','));
  check('L0 请求无 sec-ch-ua*', calls.every((c) => c.ch.length === 0), calls[0]?.ch.join(',') || '无');
  check('L0 只调用一次 MypxBd', calls.filter((c) => c.rpcid === 'MypxBd').length === 1);
  const uaAfterA = await page.evaluate(() => navigator.userAgent);
  check('L0 未改动浏览器 navigator', uaAfterA === desktopUa, uaAfterA.slice(0, 32) + '…');
  check('finalize 幂等', (await a.finalize(), await a.finalize(), true));

  // ---------- B: L0 失败 → L1 ----------
  console.log('\n[B] L0 失败 → L1 兜底');
  calls = [];
  failBatchexecute = 1; // 只让 L0 的 MypxBd 挂掉，L1 重试时已放行
  const b = await downgradeQr(page, context, {}, {
    origin,
    qrUrl,
    transport: 'auto',
    smsOpenUa: 'mobile',
    holdEnvUntil: 'verifyEnd',
    origins: [origin]
  });
  check('切到 L1', b.stage === 'L1', b.stage);
  check('L1 也降级成功', b.downgraded === true);
  check('L1 请求带 iPad UA', calls.filter((c) => c.rpcid === 'MypxBd').length >= 2 && calls.at(-1).via === 'ipad', calls.map((c) => `${c.rpcid}:${c.via}`).join(','));
  check('L1 请求无 sec-ch-ua*', calls.filter((c) => c.via === 'ipad').every((c) => c.ch.length === 0), calls.at(-1)?.ch.join(',') || '无');
  const uaDuringB = await page.evaluate(() => ({
    ua: navigator.userAgent,
    platform: navigator.platform,
    touch: navigator.maxTouchPoints
  }));
  check('L1 期间 navigator = iPad', uaDuringB.ua === IPAD_MINI_UA, uaDuringB.ua.slice(0, 34) + '…');
  check('L1 期间 platform = iPad', uaDuringB.platform === 'iPad', uaDuringB.platform);
  check('L1 期间 maxTouchPoints = 5', uaDuringB.touch === 5, String(uaDuringB.touch));

  await b.finalize();
  const uaAfterB = await page.evaluate(() => navigator.userAgent);
  check('finalize 后 navigator 还原', uaAfterB === desktopUa, uaAfterB.slice(0, 32) + '…');
  const hdrBack = await page.evaluate(async () => {
    const r = await fetch('/devicephoneverification/begin?probe=1', { cache: 'no-store' });
    return r.ok;
  });
  check('finalize 后请求恢复正常', hdrBack === true);

  await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server.close();

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${bad.length === 0 ? '全部通过' : `${bad.length} 项失败`}: ${results.length - bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('e2e 异常:', e);
  server.close();
  process.exit(1);
});
