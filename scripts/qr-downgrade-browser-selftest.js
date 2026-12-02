/**
 * applyMobileEnv 浏览器冒烟测试：在真实 Chromium 上验证
 *   - JS 侧 navigator 是否真被改成 iPad（UA / platform / maxTouchPoints / userAgentData）
 *   - HTTP 头是否真换成 iPad UA 且 sec-ch-ua* 被摘掉
 *   - restore() 之后是否干净还原
 *
 * 全部打在本地 127.0.0.1，不碰 Google：
 *   node scripts/qr-downgrade-browser-selftest.js
 */

import http from 'node:http';
import { loadPlaywright } from '../src/pw.js';
import { applyMobileEnv, IPAD_MINI_UA } from '../src/google/qr-downgrade.js';

const PAGE = '<!doctype html><html><body><h1>probe</h1></body></html>';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/probe')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.headers, null, 2));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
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

  const { chromium } = await loadPlaywright();
  let browser;
  let context;
  try {
    context = await chromium.launchPersistentContext('', { channel: 'chrome', headless: true });
  } catch (e) {
    console.log(`  · 系统 Chrome 启动失败(${e.message.slice(0, 60)})，退回 chromium`);
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  }

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });

  const before = await page.evaluate(() => navigator.userAgent);
  console.log(`\n[基线]\n  真实 UA: ${before.slice(0, 70)}…`);

  const restore = await applyMobileEnv(context, page, { origins: [origin] });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);

  console.log('\n[伪装中]');
  const nav = await page.evaluate(() => ({
    ua: navigator.userAgent,
    platform: navigator.platform,
    touch: navigator.maxTouchPoints,
    vendor: navigator.vendor,
    uaData: typeof navigator.userAgentData
  }));
  check('navigator.userAgent = iPad', nav.ua === IPAD_MINI_UA);
  check('navigator.platform = iPad', nav.platform === 'iPad', nav.platform);
  check('maxTouchPoints = 5', nav.touch === 5, String(nav.touch));
  check('vendor = Apple Computer, Inc.', nav.vendor === 'Apple Computer, Inc.', nav.vendor);
  check('userAgentData 不可见', nav.uaData === 'undefined', nav.uaData);

  const headers = await page.evaluate(async () => (await fetch('/probe', { cache: 'no-store' })).json());
  const chKeys = Object.keys(headers).filter((k) => k.toLowerCase().startsWith('sec-ch-ua'));
  check('请求头 UA 已改写', headers['user-agent'] === IPAD_MINI_UA, String(headers['user-agent']).slice(0, 40) + '…');
  check('sec-ch-ua* 全部摘掉', chKeys.length === 0, chKeys.join(',') || '无');
  check('accept-language 已覆盖', String(headers['accept-language'] || '').startsWith('zh-CN'), String(headers['accept-language']));

  await restore();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);

  console.log('\n[还原后]');
  const after = await page.evaluate(() => ({ ua: navigator.userAgent, data: typeof navigator.userAgentData }));
  check('navigator.userAgent 回到真实值', after.ua === before, after.ua.slice(0, 40) + '…');
  check('userAgentData 恢复', after.data === 'object', after.data);
  const headers2 = await page.evaluate(async () => (await fetch('/probe', { cache: 'no-store' })).json());
  check('请求头 UA 已还原', headers2['user-agent'] === before, String(headers2['user-agent']).slice(0, 40) + '…');
  check(
    'sec-ch-ua 随真实浏览器回来',
    Object.keys(headers2).some((k) => k.toLowerCase().startsWith('sec-ch-ua')),
    Object.keys(headers2).filter((k) => k.toLowerCase().startsWith('sec-ch-ua')).join(',') || '无'
  );

  await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server.close();

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${bad.length === 0 ? '全部通过' : `${bad.length} 项失败`}: ${results.length - bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('浏览器冒烟异常:', e);
  server.close();
  process.exit(1);
});
