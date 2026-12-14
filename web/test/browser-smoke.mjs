import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromeExe } from '../../src/sidecar.js';
import { loadPlaywright } from '../../src/pw.js';
import { channelCredentials, fixtureCredentials, startFixtureServer } from './fixture-server.mjs';

const { chromium } = await loadPlaywright();
const fixture = await startFixtureServer({ distDir: fileURLToPath(new URL('../dist/', import.meta.url)) });
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.FOOGLE_TEST_CHROME || chromeExe() || undefined,
    headless: true
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === fixture.baseUrl) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  let streams = 0;
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/events') streams++;
  });
  const nav = page.getByRole('navigation', { name: '主导航' });
  const heading = name => page.getByRole('heading', { name, level: 1, exact: true });

  async function assertPicker(select) {
    const styles = await select.evaluate(element => ({
      supported: CSS.supports('appearance', 'base-select') && CSS.supports('selector(::picker(select))'),
      appearance: getComputedStyle(element).appearance,
      radius: getComputedStyle(element, '::picker(select)').borderRadius,
    }));
    if (styles.supported) {
      assert.equal(styles.appearance, 'base-select');
      assert.equal(styles.radius, '10px');
    }
    return styles.supported;
  }

  async function loginPage(page, route, credentials) {
    const target = fixture.baseUrl + route;
    await page.goto(target);
    await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
    await page.getByLabel('密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(target);
  }

  await loginPage(page, '/app/overview', fixtureCredentials);
  await heading('运维概览').waitFor();
  const metric = page.getByRole('link', { name: /纳管账号/ });
  await metric.waitFor();
  assert.match(await metric.innerText(), /\b8\b/);
  await page.getByText('实时连接', { exact: true }).waitFor();
  if (process.env.FOOGLE_SMOKE_SCREENSHOT) await page.screenshot({ path: process.env.FOOGLE_SMOKE_SCREENSHOT, fullPage: true });

  const toggleActivity = page.getByRole('button', { name: '任务与日志侧栏' });
  const activity = page.getByRole('complementary', { name: '任务与日志侧栏' });
  await toggleActivity.click({ timeout: 3000 });
  assert.equal(await toggleActivity.getAttribute('aria-expanded'), 'true');
  await activity.getByText('测试工作台等待人工确认', { exact: true }).waitFor();
  const dockBounds = await activity.boundingBox();
  assert.ok(dockBounds && Math.round(dockBounds.x + dockBounds.width) === 1440, 'the dock sits at the right edge');
  await activity.getByRole('button', { name: '日志', exact: true }).click();
  await activity.getByText('示例登录已完成', { exact: true }).waitFor();
  await nav.getByRole('link', { name: '子号', exact: true }).click();
  await heading('子号管理').waitFor();
  assert.equal(await activity.getByRole('button', { name: '日志', exact: true }).getAttribute('aria-pressed'), 'true');
  await activity.getByText('示例登录已完成', { exact: true }).waitFor();
  assert.equal(streams, 1, 'the right panel uses the existing stream');
  await activity.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await activity.waitFor({ state: 'hidden' });
  await nav.getByRole('link', { name: '运维概览', exact: true }).click();

  await page.getByRole('link', { name: /查看任务.*任务待人工处理/ }).click();
  await heading('任务与日志').waitFor();
  await page.getByText('测试工作台等待人工确认', { exact: true }).waitFor();
  await page.getByRole('button', { name: '已登录，复核邮箱' }).click();
  await page.getByText('暂无符合条件的任务').waitFor();
  const jobs = await (await fixture.request('/api/jobs')).json();
  assert.equal(jobs.jobs.find(job => job.id === '000000000104').state, 'done');
  await page.getByRole('link', { name: '日志', exact: true }).click();
  await page.getByText('示例登录已完成', { exact: true }).waitFor();

  let finishRefresh;
  const refreshGate = new Promise(resolve => { finishRefresh = resolve; });
  await page.route('**/api/logs', async route => {
    await refreshGate;
    await route.continue();
  }, { times: 1 });
  const refresh = page.getByRole('button', { name: '刷新', exact: true });
  const refreshing = page.getByRole('button', { name: '刷新中…', exact: true });
  try {
    await refresh.click();
    await refreshing.waitFor({ timeout: 2000 });
    assert.equal(await refreshing.getAttribute('aria-busy'), 'true');
    assert.equal(await refreshing.isDisabled(), true);
    assert.equal(await page.getByText('示例登录已完成', { exact: true }).isVisible(), true);
  } finally {
    finishRefresh();
  }
  await refresh.waitFor();
  assert.equal(await refresh.isEnabled(), true);

  await nav.getByRole('link', { name: '运维概览', exact: true }).click();
  await page.getByRole('link', { name: /查看代理.*代理体检失败/ }).click();
  await heading('代理池').waitFor();
  await page.getByText('测试出口不可用', { exact: true }).waitFor();
  assert.equal(await page.locator('tbody tr').count(), 1);

  await nav.getByRole('link', { name: '代理池', exact: true }).click();
  await assertPicker(page.getByRole('combobox', { name: '状态', exact: true }));
  const poolProxy = page.getByRole('row', { name: /容器 c001c001c001/ });
  await poolProxy.getByRole('checkbox').check();
  assert.equal(await page.getByRole('button', { name: '解绑选中' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '删除选中' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '体检选中' }).isEnabled(), true);

  await nav.getByRole('link', { name: '池容器', exact: true }).click();
  await heading('池容器').waitFor();
  await page.getByRole('link', { name: '查看 pool-2 的子号' }).click();
  const sam = page.getByRole('row', { name: /independent\.sam@example\.test/ });
  await sam.waitFor();
  assert.match(page.url(), /\/accounts\/children\?pool=c002c002c002$/);
  assert.equal(await page.locator('tbody tr').count(), 1);
  await sam.getByRole('link', { name: 'pool-2' }).click();
  await page.getByRole('heading', { name: 'pool-2', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'pool-1', exact: true }).count(), 0);

  await nav.getByRole('link', { name: '母号', exact: true }).click();
  const alpha = page.getByRole('row', { name: /master\.alpha@example\.test/ });
  await alpha.getByRole('checkbox').check();
  assert.equal(await page.locator('tbody input[type=checkbox]:checked').count(), 1);
  await nav.getByRole('link', { name: '子号', exact: true }).click();
  await page.getByRole('row', { name: /child\.alex@example\.test/ }).waitFor();
  assert.equal(await page.locator('tbody input[type=checkbox]:checked').count(), 0);

  const email = 'browser-import@example.test';
  const readAccounts = async () => (await (await fixture.request('/api/accounts')).json()).accounts;
  await page.getByRole('button', { name: '导入子号', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '导入子号' });
  const importAction = importer.getByRole('combobox', { name: '导入后自动动作' });
  if (await assertPicker(importAction)) {
    await importAction.click();
    await importer.locator('select:open').waitFor();
    await page.keyboard.press('Escape');
    await importer.locator('select:open').waitFor({ state: 'hidden' });
    assert.equal(await importer.isVisible(), true);
  }
  await importer.getByLabel('账号文本').fill(`${email}----fixture-password`);
  await importer.getByText('新增 1', { exact: true }).waitFor();
  assert.equal((await readAccounts()).some(account => account.email === email), false);
  await importer.getByRole('button', { name: '确认导入' }).click();
  const imported = page.getByRole('row', { name: new RegExp(email.replace('.', '\\.')) });
  await imported.waitFor();
  await imported.getByRole('checkbox').check();
  await page.getByRole('button', { name: '划分母号', exact: true }).click();
  const assign = page.getByRole('dialog', { name: '划分母号' });
  await assign.getByLabel('归属母号').selectOption('master.beta@example.test');
  await assign.getByRole('button', { name: '确认划分' }).click();
  await imported.getByRole('link', { name: 'master.beta@example.test' }).waitFor();
  const importedAccount = (await readAccounts()).find(account => account.email === email);
  assert.equal(importedAccount.parentEmail, 'master.beta@example.test');

  await imported.getByRole('checkbox').check();
  const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/batch' && req.method() === 'POST');
  await page.locator('[aria-label="批量操作"]').getByRole('button', { name: '关闭', exact: true }).click();
  assert.deepEqual((await request).postDataJSON(), { action: 'close', ids: [importedAccount.id] });

  await nav.getByRole('link', { name: '设置', exact: true }).click();
  await heading('运行设置').waitFor();
  await assertPicker(page.getByRole('combobox', { name: '国家', exact: true }));
  await toggleActivity.click();
  assert.equal(await activity.getByRole('button', { name: '日志', exact: true }).getAttribute('aria-pressed'), 'true');
  const logLevel = activity.getByRole('combobox', { name: '侧栏日志级别' });
  if (await assertPicker(logLevel)) {
    await logLevel.focus();
    await page.keyboard.press('Space');
    await activity.locator('select:open').waitFor();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await logLevel.inputValue(), 'error');
    await logLevel.click();
    await activity.locator('select:open').waitFor();
    await page.keyboard.press('Escape');
    await activity.locator('select:open').waitFor({ state: 'hidden' });
    assert.equal(await activity.isVisible(), true);
    await logLevel.selectOption('');
  }
  await activity.getByRole('button', { name: '清屏' }).click();
  await activity.getByText('暂无符合条件的日志', { exact: true }).waitFor();
  await page.getByLabel('并发实例数').fill('5');
  const settings = page.waitForResponse(res => new URL(res.url()).pathname === '/api/config' && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: '保存设置' }).click();
  assert.equal((await settings).ok(), true);
  const config = (await (await fixture.request('/api/config')).json()).config;
  assert.equal(config.maxConcurrentInstances, 5);
  assert.equal(config.browserMode, 'roxy');
  await activity.getByText('配置已更新: maxConcurrentInstances', { exact: true }).waitFor();

  await nav.getByRole('link', { name: '子号', exact: true }).click();
  await imported.waitFor();
  assert.equal(streams, 1, 'page navigation reuses the SSE connection');

  await page.reload();
  await page.getByRole('row', { name: /child\.alex@example\.test/ }).waitFor();
  await activity.getByText('配置已更新: maxConcurrentInstances', { exact: true }).waitFor();
  await page.setViewportSize({ width: 660, height: 850 });
  await nav.getByRole('link', { name: '运维概览', exact: true }).click();
  await heading('运维概览').waitFor();
  assert.equal(await activity.isVisible(), true);
  assert.ok((await activity.boundingBox())?.width < 660);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('浏览器通过。路由、常驻侧栏、实时更新、刷新反馈、下拉键盘操作、导入、批量作用域、设置回读和窄屏布局。');

  const publicContext = await browser.newContext({ viewport: { width: 390, height: 840 }, colorScheme: 'dark' });
  await publicContext.route('**/*', route => (
    new URL(route.request().url()).origin === fixture.baseUrl ? route.continue() : route.abort()
  ));
  const qrPage = await publicContext.newPage();
  const qrErrors = [];
  qrPage.on('pageerror', error => qrErrors.push(error.message));
  await loginPage(qrPage, '/qrc/laos', channelCredentials);
  await qrPage.getByRole('heading', { name: '扫码工作台' }).waitFor();
  const claim = qrPage.getByRole('button', { name: '认领并显示二维码' });
  await claim.waitFor();
  await qrPage.getByText('本渠道视图', { exact: true }).waitFor();
  await qrPage.getByText(channelCredentials.email + ' · 渠道', { exact: true }).waitFor();
  assert.equal(await qrPage.getByRole('link', { name: '管理后台' }).count(), 0);
  assert.equal(await qrPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  let finishClaim;
  const claimGate = new Promise(resolve => { finishClaim = resolve; });
  await qrPage.route('**/api/accounts/*/qr-claim', async route => {
    await claimGate;
    await route.continue();
  }, { times: 1 });
  try {
    await claim.click();
    const claiming = qrPage.getByRole('button', { name: '认领中…' });
    await claiming.waitFor();
    assert.equal(await claiming.isDisabled(), true);
    assert.equal(await claiming.getAttribute('aria-busy'), 'true');
  } finally {
    finishClaim();
  }
  const image = qrPage.getByRole('img', { name: 'child.kai@example.test 的验证二维码' });
  await image.waitFor();
  assert.ok(await image.evaluate(img => img.decode().then(() => img.naturalWidth > 0)));

  let finishQueue;
  const queueGate = new Promise(resolve => { finishQueue = resolve; });
  await qrPage.route('**/api/qr-queue', async route => {
    await queueGate;
    await route.continue();
  }, { times: 1 });
  const refreshQueue = qrPage.getByRole('button', { name: '刷新队列', exact: true });
  try {
    await refreshQueue.click();
    const queueBusy = qrPage.getByRole('button', { name: '刷新中…', exact: true });
    await queueBusy.waitFor();
    assert.equal(await queueBusy.isDisabled(), true);
    assert.equal(await image.isVisible(), true);
  } finally {
    finishQueue();
  }
  await refreshQueue.waitFor();

  await qrPage.route('**/api/qr-queue', route => route.fulfill({
    status: 503, json: { ok: false, error: '测试队列暂时不可用' },
  }), { times: 1 });
  await refreshQueue.click();
  const queueError = qrPage.getByRole('alert');
  await queueError.getByText(/测试队列暂时不可用/).waitFor();
  assert.equal(await image.isVisible(), true);
  await refreshQueue.click();
  await queueError.waitFor({ state: 'hidden' });

  await qrPage.getByRole('button', { name: '释放', exact: true }).click();
  await claim.waitFor();

  const blocked = await publicContext.request.get(fixture.baseUrl + '/app/accounts/children', { maxRedirects: 0 });
  assert.equal(blocked.status(), 403);
  await qrPage.getByRole('button', { name: '退出登录', exact: true }).click();
  await qrPage.waitForURL(fixture.baseUrl + '/login');
  assert.equal((await publicContext.request.get(fixture.baseUrl + '/api/qr-queue')).status(), 401);
  assert.deepEqual(qrErrors, []);
  console.log('扫码台浏览器通过。渠道登录、角色边界、二维码认领、加载提示、失败恢复和手机布局。');
} finally {
  await browser?.close();
  await fixture.stop();
}
