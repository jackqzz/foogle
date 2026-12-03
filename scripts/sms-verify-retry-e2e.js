/**
 * 换号重试端到端（christekus474 事故回归）：
 *   第一轮：号码收不到码 → 超时 → 取消 → backToPhoneStep 落在「方式选择页」
 *   第二轮：必须重新点选短信方式（而不是往没有输入框的页面填空气）→ 新号通关
 *
 * 事故实证：20261203-191649-sms-fill-phone-failed.png —— 退回后停在 method 页，
 * 重试直接填号致死。本测试断言 method 被点击两次（每轮一次）。
 *
 *   node scripts/sms-verify-retry-e2e.js
 */
import http from 'node:http';
import { SmsBower } from '../src/google/smsbower.js';
import { runSmsVerification, detectSmsStep } from '../src/google/sms-verify.js';

const KEY = 'testkey';
const P1 = '447000000001';
const P2 = '447000000002';
const CODE = '552211';

/* 三态夹具页：method(方式选择) → phone(填号) → code(填码)。
   code 页放「尝试其他方式」按钮，点了退回 method——复刻 Google 真实导航 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>.hide{display:none}</style></head><body>
<div id="method" class="">
  <p>Choose a way to verify</p>
  <ul><li id="m-sms">短信 Verify your phone number</li><li>扫码 Scan QR code</li></ul>
</div>
<div id="step1" class="hide">
  <p>输入您的手机号</p>
  <input type="tel" aria-label="手机号码" id="phone">
  <button id="submit">下一步</button>
</div>
<div id="step2" class="hide">
  <p>输入您收到的验证码</p>
  <input type="text" aria-label="验证码" id="code">
  <button id="submitCode">验证</button>
  <button id="resend">重新发送</button>
  <button id="otherway">尝试其他方式</button>
</div>
<script>
  const log = [];
  const show = (id) => { for (const d of ['method','step1','step2']) document.getElementById(d).classList.toggle('hide', d !== id); };
  document.getElementById('m-sms').onclick = () => { log.push('method-click'); show('step1'); };
  document.getElementById('submit').onclick = () => {
    log.push('phone:' + document.getElementById('phone').value);
    show('step2');
  };
  document.getElementById('submitCode').onclick = () => {
    const v = document.getElementById('code').value;
    log.push('code:' + v);
    document.body.innerHTML = v === '${CODE}' ? '<h1>验证成功</h1>' : '<h1>验证码错误</h1>';
  };
  document.getElementById('otherway').onclick = () => { log.push('back-to-method'); show('method'); };
  window.__log = log;
  show('method');
</script></body></html>`;

const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const activations = new Map(); // id → {phone, serve:boolean}
let nn = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (b) => { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(b); };
  if (!u.pathname.includes('handler_api')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  const action = u.searchParams.get('action');
  if (u.searchParams.get('api_key') !== KEY) return send('BAD_KEY');
  if (action === 'getNumber') {
    nn++;
    const id = nn === 1 ? '910001' : '910002';
    const phone = nn === 1 ? P1 : P2;
    activations.set(id, { phone, serve: nn === 2, cancelled: false });
    return send(`ACCESS_NUMBER:${id}:${phone}`);
  }
  if (action === 'setStatus') {
    const id = u.searchParams.get('id');
    const st = u.searchParams.get('status');
    if (st === '8' && activations.has(id)) activations.get(id).cancelled = true;
    return send(st === '8' ? 'ACCESS_CANCEL' : st === '6' ? 'ACCESS_ACTIVATION' : 'ACCESS_READY');
  }
  if (action === 'getStatus') {
    const id = u.searchParams.get('id');
    const act = activations.get(id);
    if (!act) return send('NO_ACTIVATION');
    if (act.cancelled) return send('STATUS_CANCEL');
    return send(act.serve ? `STATUS_OK:${CODE}` : 'STATUS_WAIT_CODE');
  }
  return send('BAD_ACTION');
});

async function loadPlaywright() {
  try { return await import('playwright-core'); } catch { return await import('playwright'); }
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  /* minAgeMs:0 —— 测试不等平台 2 分钟窗口，取消立即执行 */
  const cli = new SmsBower({ apiKey: KEY, baseUrl: `${origin}/stubs/handler_api.php`, minAgeMs: 0, log: () => {} });

  const { chromium } = await loadPlaywright();
  let browser, context;
  try {
    context = await chromium.launchPersistentContext('', { channel: 'chrome', headless: true });
  } catch {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  }
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  const s0 = await detectSmsStep(page);
  check('初始识别为 method', s0.step === 'method', s0.step);

  const r = await runSmsVerification(page, { email: 'retry@test' }, {
    client: cli,
    codeTimeoutMs: 3500,   // 第一轮 3.5s 超时（代替生产 90s）
    intervalMs: 400,
    maxNumbers: 2,
    country: { dial: '44', iso: 'GB' }
  });

  const log = await page.evaluate(() => window.__log || []);
  const methodClicks = log.filter((x) => x === 'method-click').length;
  check('整体成功（第二轮通关）', r.ok === true, r.detail);
  check('第一轮号码已取消退款', activations.get('910001')?.cancelled === true);
  check('method 被重选两次（每轮一次）', methodClicks === 2, `clicks=${methodClicks}`);
  check('第二轮填的是新号', log.some((x) => x === 'phone:+' + P2), JSON.stringify(log.filter((x) => x.startsWith('phone:'))));
  check('验证码来自第二激活', r.activationId === '910002', r.activationId);

  await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server.close();
  const bad = results.filter((x) => !x.ok);
  console.log(bad.length ? `\n${bad.length} 项失败: ${results.length - bad.length}/${results.length}` : `\n全部通过: ${results.length}/${results.length}`);
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => {
  console.error('e2e 异常:', e);
  process.exit(1);
});
