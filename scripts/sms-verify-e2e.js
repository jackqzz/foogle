/**
 * 短信环节端到端：真 Chromium 页面 + 本地 mock 接码平台，跑「取号 → 填号 → 等码 → 填码」。
 *
 * 页面故意做成 Google 那种「两个 tel 输入同存 DOM、靠 hidden 切换」的形态，
 * 用来验证 detectSmsStep 不会被隐藏节点误导。
 *
 *   node scripts/sms-verify-e2e.js
 */

import http from 'node:http';
import { loadPlaywright } from '../src/pw.js';
import { config } from '../src/config.js';
import { SmsBower } from '../src/google/smsbower.js';
import { runSmsVerification, detectSmsStep } from '../src/google/sms-verify.js';

// 测试里打开短信环节并把轮询压到毫秒级
config.sms.enabled = true;
config.sms.pollIntervalMs = 10;
config.sms.codeTimeoutMs = 8000;

const KEY = 'E2EKEY000111222333';
const PHONE = '79991234567';
const CODE = '482913';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Verify</title>
<style>.hide{display:none}</style></head><body>
<h2>输入您的手机号</h2>
<div id="step1">
  <div role="combobox" aria-label="国家">中国 +86</div>
  <input type="tel" aria-label="手机号码" id="phone">
  <div id="countryInput" style="display:none"></div>
  <button id="submit">下一步</button>
</div>
<div id="step2" class="hide">
  <p>输入您收到的验证码</p>
  <input type="text" aria-label="验证码" id="code">
  <button id="submitCode">验证</button>
  <button id="resend">重新发送</button>
</div>
<script>
  const log = [];
  document.getElementById('submit').onclick = () => {
    log.push('phone:' + document.getElementById('phone').value);
    document.getElementById('step1').classList.add('hide');
    document.getElementById('step2').classList.remove('hide');
  };
  document.getElementById('submitCode').onclick = () => {
    const v = document.getElementById('code').value;
    log.push('code:' + v);
    document.body.innerHTML = v === '${CODE}' ? '<h1>验证成功</h1>' : '<h1>验证码错误</h1>';
  };
  window.__log = log;
</script></body></html>`;

let codeServed = false;
let statusCalls = 0;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const action = u.searchParams.get('action');
  const send = (b) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(b);
  };
  if (!u.pathname.includes('handler_api')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  if (u.searchParams.get('api_key') !== KEY) return send('BAD_KEY');
  if (action === 'getBalance') return send('ACCESS_BALANCE:9.99');
  if (action === 'getNumber') return send(`ACCESS_NUMBER:777001:${PHONE}`);
  if (action === 'setStatus') {
    const st = u.searchParams.get('status');
    return send(st === '8' ? 'ACCESS_CANCEL' : st === '6' ? 'ACCESS_ACTIVATION' : 'ACCESS_READY');
  }
  if (action === 'getStatus') {
    statusCalls++;
    if (statusCalls < 2) return send('STATUS_WAIT_CODE');
    if (!codeServed) {
      codeServed = true;
      return send(`STATUS_OK:${CODE}`);
    }
    return send(`STATUS_OK:${CODE}`);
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
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const cli = new SmsBower({ apiKey: KEY, baseUrl: `${origin}/stubs/handler_api.php`, log: () => {} });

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

  console.log('\n[步骤识别]');
  const s1 = await detectSmsStep(page);
  check('初始识别为 phone', s1.step === 'phone', s1.step);

  console.log('\n[闭环]');
  const r = await runSmsVerification(page, { email: 'e2e@test' }, {
    client: cli,
    getNumber: {},
    country: { dial: '+86', iso: 'CN' }
  });
  check('整体成功', r.ok === true, r.detail);
  check('号码写入页面', String(await page.evaluate(() => window.__log?.[0] || '')).includes(PHONE), await page.evaluate(() => window.__log?.[0]));
  check('验证码写入页面', String(await page.evaluate(() => window.__log?.[1] || '')).includes(CODE), await page.evaluate(() => window.__log?.[1]));
  check('提交后页面变为验证成功', (await page.textContent('body'))?.includes('验证成功'));
  check('返回激活信息', r.activationId === '777001' && r.phone === PHONE, `${r.activationId}/${r.phone}`);

  await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server.close();

  const bad = results.filter((x) => !x.ok);
  console.log(`\n${bad.length === 0 ? '全部通过' : `${bad.length} 项失败`}: ${results.length - bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('e2e 异常:', e);
  server.close();
  process.exit(1);
});
