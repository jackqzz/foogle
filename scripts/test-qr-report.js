// Offline browser test. Serve only the actual queue template and synthetic history.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const template = readFileSync(new URL('../src/qr-queue.html', import.meta.url), 'utf8');
const html = template.replace('<!-- QR_REPORT -->', () => readFileSync(new URL('../src/qr-report.html', import.meta.url), 'utf8'));
const css = readFileSync(new URL('../public/qr-queue.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/qr-queue.js', import.meta.url), 'utf8');
const checks = readFileSync(new URL('../public/qr-check.js', import.meta.url), 'utf8');
const base = Date.now() - 600_000;
function session(accountId, status, n, owner = '') {
  const time = base + n * 10000;
  return { id: 's' + n, accountId, email: accountId + '@example.test', status, owner,
    refreshIdx: 0, createdAt: time, claimedAt: owner ? time + 1 : 0,
    resolvedAt: status === 'pending' ? 0 : time + 1000, via: '', detail: '测试记录 ' + n };
}
let sessions = [session('alpha', 'failed', 8, 'Bob'), session('beta', 'confirmed', 7),
  session('alpha', 'expired', 6), session('alpha', 'confirmed', 5, 'Alice'),
  session('alpha', 'rejected', 4, 'Bob'), session('alpha', 'aborted', 3),
  session('gamma', 'pending', 2), session('delta', 'failed', 1, '<img src=x>')];
sessions.at(-1).email = 'averylongaccountnamefordisplay@example.test';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/qrc') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/qr-queue.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/qr-queue.js') return route.fulfill({ contentType: 'text/javascript', body: js });
    if (url.pathname === '/qr-check.js') return route.fulfill({ contentType: 'text/javascript', body: checks });
    if (url.pathname === '/api/qr-queue') return route.fulfill({ json: {
      ok: true, items: [], stats: {}, candidates: [], sessions, serverTime: Date.now()
    } });
    return route.abort();
  });
  await page.goto('http://offline.test/qrc');
  await page.locator('#done summary').first().waitFor();
  const refresh = page.getByRole('button', { name: '刷新队列', exact: true });
  const updateSessions = async (next) => {
    sessions = next;
    await refresh.click();
    await refresh.waitFor();
  };
  const rows = page.locator('#done details');
  assert.equal(await rows.count(), 4, 'one collapsed row per account');
  assert.equal(await page.locator('#done details[open]').count(), 0);
  const alpha = rows.filter({ hasText: 'alpha@example.test' });
  const summary = alpha.locator('summary');
  assert.equal(await summary.locator('.qr-state').textContent(), '失败');
  assert.match(await summary.innerText(), /Alice/);
  assert.doesNotMatch(await summary.innerText(), /Bob/);
  assert.match(await summary.locator('.qr-failures').innerText(), /^2/);
  assert.equal(await summary.locator('.qr-total').innerText(), '1 / 5');
  assert.deepEqual((await summary.locator('span').allTextContents()).slice(-2), ['1', '1']);
  assert.match(await rows.nth(1).locator('summary').innerText(), /未认领/);
  if (process.env.QR_REPORT_PREVIEW) await page.locator('#done').screenshot({path: `${process.env.QR_REPORT_PREVIEW}/overview.png`});
  await summary.click();
  assert.equal(await alpha.locator('li:visible').count(), 5);
  assert.match(await alpha.locator('li').first().innerText(), /Bob/);
  await page.getByRole('button', { name: /曾通过/ }).click();
  assert.equal(await page.locator('#done details:visible').count(), 2);
  await updateSessions([...sessions, { ...sessions[0], id: 'new', createdAt: Date.now(), resolvedAt: Date.now(), status: 'confirmed', owner: 'Chris' }]);
  assert.equal(await page.locator('#done details:visible').count(), 2);
  assert.equal(await alpha.locator('li:visible').count(), 6);
  assert.match(await summary.innerText(), /Chris/);
  const noPass = page.getByRole('button', { name: /未通过/ });
  assert.equal(await noPass.count(), 1, 'allow filtering accounts with no successful scan and no active session');
  await noPass.click();
  assert.equal(await page.locator('#done details:visible').count(), 1);
  await page.locator('#done').getByRole('button', { name: /全部/ }).click();
  assert.equal(await page.locator('#done img').count(), 0);
  for (const width of [1280, 901, 390, 320]) {
    await page.setViewportSize({width, height:900});
    assert.ok(await page.locator('#done').evaluate(e => e.scrollWidth <= e.clientWidth));
    assert.ok(await summary.evaluate(e => e.children[6].clientHeight <= 21), 'termination count stays on one line');
    if (process.env.QR_REPORT_PREVIEW) await page.locator('#done').screenshot({path: `${process.env.QR_REPORT_PREVIEW}/report-${width}.png`});
  }
  await updateSessions([{ ...sessions[0], status: 'unverified', via: 'scan_closed' }]);
  assert.equal(await rows.locator('summary .qr-state').textContent(), '未核实');
  assert.equal(await rows.locator('summary .qr-total').textContent(), '0 / 1');
  assert.equal(await rows.locator('summary .qr-owner').textContent(), '—');
  await page.getByRole('button', {name:/未通过/}).click();
  assert.equal(await page.locator('#done details:visible').count(),0);
  await page.getByRole('button', {name:/未核实/}).click();
  assert.equal(await page.locator('#done details:visible').count(),1);
  await updateSessions([{ ...sessions[0], status: 'verifying', progressAt: Date.now() }]);
  await page.getByRole('button',{name:/进行中/}).click();
  assert.equal(await rows.locator('summary .qr-state').textContent(),'解锁中');
  await updateSessions([{...sessions[0],status:'system_error'}, {...sessions[0],id:'swap',status:'replaced',resolvedAt:base}]);
  await page.locator('#done nav').getByText(/系统异常/).click();
  assert.equal(await rows.locator('summary .qr-state').innerText(),'系统异常');
  assert.equal(await rows.locator('summary .qr-failures').innerText(),'0');
  await updateSessions([]);
  assert.equal(await rows.count(), 0);
  assert.deepEqual(errors, []);
  console.log('QR report passed: grouping, attribution, counts, filters, refresh, escaping, mobile, empty history');
} finally {
  await browser.close();
}
