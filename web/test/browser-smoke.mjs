import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromeExe } from '../../src/sidecar.js';
import { loadPlaywright } from '../../src/pw.js';
import { channelCredentials, fixtureCredentials, startFixtureServer } from './fixture-server.mjs';
import { checkSelfPasswordReset } from './system-browser.mjs';

const { chromium } = await loadPlaywright();
const distDir = fileURLToPath(new URL('../dist/', import.meta.url));
const fixture = await startFixtureServer({ distDir, autoImport: true });
let browser;
let demo;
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

  async function loginPage(page, route, credentials, baseUrl = fixture.baseUrl) {
    const target = baseUrl + route;
    await page.goto(target);
    await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
    await page.getByLabel('密码', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(target);
  }

  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(fixture.baseUrl + '/login');
  const loginForm = page.locator('#login-form');
  await page.getByRole('heading', { name: '登录', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await loginForm.getByLabel('邮箱').fill(fixtureCredentials.email);
  await loginForm.getByLabel('密码').fill('incorrect-fixture');
  let finishLogin;
  const loginGate = new Promise(resolve => { finishLogin = resolve; });
  await page.route('**/api/auth/login', async route => {
    await loginGate;
    await route.continue();
  }, { times: 1 });
  try {
    await loginForm.getByRole('button', { name: '登录', exact: true }).click();
    const signingIn = loginForm.getByRole('button', { name: '正在登录…', exact: true });
    await signingIn.waitFor();
    assert.equal(await signingIn.isDisabled(), true);
  } finally {
    finishLogin();
  }
  await loginForm.getByRole('alert').getByText('邮箱或密码不正确').waitFor();
  await loginForm.getByLabel('密码').fill(fixtureCredentials.password);
  await loginForm.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(fixture.baseUrl + '/accounts/masters');
  await heading('母号管理').waitFor();
  await page.setViewportSize({ width: 1440, height: 950 });
  await nav.getByRole('link', { name: '运维概览', exact: true }).click();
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

  async function filterColors(button) {
    await page.mouse.move(0, 0);
    return button.evaluate(async element => {
      const style = getComputedStyle(element);
      await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
      return { background: style.backgroundColor, border: style.borderTopColor, color: style.color };
    });
  }

  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByRole('button', { name: '切换深色主题' }).click();
    await page.locator(`html[data-console-theme="${theme}"]`).waitFor({ state: 'attached' });
    for (const name of [/隐藏无订阅/, /隐藏死号/]) {
      const enabled = page.getByRole('button', { name, pressed: true });
      const disabled = page.getByRole('button', { name, pressed: false });
      const pressedStyle = await filterColors(enabled);
      await enabled.click();
      const unpressedStyle = await filterColors(disabled);
      assert.notEqual(pressedStyle.background, unpressedStyle.background, `${name} needs a selected fill in ${theme}`);
      assert.notEqual(pressedStyle.border, unpressedStyle.border, `${name} needs a selected border in ${theme}`);
      await disabled.click();
      assert.deepEqual(await filterColors(enabled), pressedStyle);
    }
  }
  await page.getByRole('button', { name: '切换浅色主题' }).click();

  const email = 'browser-import@example.test';
  const readAccounts = async () => (await (await fixture.request('/api/accounts')).json()).accounts;
  await page.getByRole('button', { name: '导入子号', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '导入子号' });
  const importAction = importer.getByRole('combobox', { name: '导入后自动动作' });
  await importer.getByText('新增账号进入自动流水线。').waitFor();
  if (await assertPicker(importAction)) {
    await importAction.click();
    await importer.locator('select:open').waitFor();
    await page.keyboard.press('Escape');
    await importer.locator('select:open').waitFor({ state: 'hidden' });
    assert.equal(await importer.isVisible(), true);
  }
  await importAction.selectOption('warmup');
  await importer.getByLabel('账号文本').fill(`${email}----fixture-password`);
  await importer.getByText('新增 1', { exact: true }).waitFor();
  assert.equal((await readAccounts()).some(account => account.email === email), false);
  const confirmedImport = page.waitForResponse(res => new URL(res.url()).pathname === '/api/accounts/import' && !res.request().postDataJSON().dryRun);
  await importer.getByRole('button', { name: '确认导入' }).click();
  const importResponse = await confirmedImport;
  assert.equal(importResponse.request().postDataJSON().afterAction, 'warmup');
  assert.deepEqual((await importResponse.json()).importJobs, { action: 'warmup', queued: 1, skipped: 0 });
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
  assert.equal(importedAccount.importedBy, fixture.user.id);
  const importerFilter = page.getByRole('combobox', { name: '导入人' });
  await importerFilter.selectOption({ label: fixtureCredentials.email });
  await page.waitForURL(url => url.searchParams.get('importedBy') === fixture.user.id);
  assert.equal(await page.locator('tbody tr').count(), 1);
  await imported.getByRole('cell', { name: fixtureCredentials.email, exact: true }).waitFor();
  await imported.getByRole('button', { name: '详情', exact: true }).click();
  const detail = page.getByRole('dialog', { name: email, exact: true });
  await detail.getByText(fixtureCredentials.email, { exact: true }).waitFor();
  await detail.getByRole('button', { name: '关闭', exact: true }).first().click();
  await detail.waitFor({ state: 'hidden' });
  await importerFilter.selectOption('all');
  await page.waitForURL(url => url.searchParams.get('importedBy') === 'all');

  await imported.getByRole('checkbox').check();
  const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/batch' && req.method() === 'POST');
  await page.locator('[aria-label="批量操作"]').getByRole('button', { name: '关闭', exact: true }).click();
  assert.deepEqual((await request).postDataJSON(), { action: 'close', ids: [importedAccount.id] });

  await page.getByRole('button', { name: '推送账号', exact: true }).click();
  const pushDialog = page.getByRole('dialog', { name: '推送账号' });
  await pushDialog.getByText(/暂无可用的推送目标/).waitFor();
  await pushDialog.getByText('缺授权 1', { exact: true }).waitFor();
  assert.equal(await pushDialog.getByRole('button', { name: '确认推送' }).isDisabled(), true);
  await pushDialog.getByRole('button', { name: '取消' }).click();

  const acceptConfirmation = dialog => dialog.accept();
  page.once('dialog', acceptConfirmation);
  const removal = page.waitForRequest(req => new URL(req.url()).pathname === '/api/accounts/delete');
  await page.getByRole('button', { name: '移除子号', exact: true }).click();
  assert.deepEqual((await removal).postDataJSON(), { ids: [importedAccount.id], soft: true });
  await imported.waitFor({ state: 'hidden' });
  await nav.getByRole('link', { name: '已删除账号', exact: true }).click();
  await heading('已删除账号').waitFor();
  await imported.getByRole('button', { name: '恢复账号' }).click();
  await imported.waitFor({ state: 'hidden' });
  await nav.getByRole('link', { name: '子号', exact: true }).click();
  await imported.getByRole('link', { name: 'master.beta@example.test' }).waitFor();

  await imported.getByRole('checkbox').check();
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '导出账号（文本）' });
  const exportAndMark = exportDialog.getByRole('button', { name: '导出并标记外部' });
  await exportDialog.locator('textarea').waitFor();
  let externalRequests = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/accounts/external') externalRequests++; });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    document.execCommand = () => false;
  });
  page.once('dialog', acceptConfirmation);
  await exportAndMark.click();
  await exportDialog.getByText('复制 1 个账号失败').waitFor();
  assert.equal(externalRequests, 0);
  assert.ok((await exportDialog.locator('textarea').inputValue()).startsWith(email));
  await page.evaluate(() => {
    document.execCommand = command => command === 'copy' && document.activeElement instanceof HTMLTextAreaElement
      && document.activeElement.selectionEnd === document.activeElement.value.length;
  });
  page.once('dialog', acceptConfirmation);
  const marked = page.waitForRequest(req => new URL(req.url()).pathname === '/api/accounts/external');
  await exportAndMark.click();
  assert.deepEqual((await marked).postDataJSON(), { ids: [importedAccount.id], on: true, by: 'export' });
  await exportDialog.waitFor({ state: 'hidden' });
  await nav.getByRole('link', { name: '外部账号', exact: true }).click();
  await heading('外部账号').waitFor();
  await imported.getByRole('button', { name: '拉回账号列表' }).click();
  await imported.waitFor({ state: 'hidden' });

  await nav.getByRole('link', { name: '母号', exact: true }).click();
  await alpha.getByRole('button', { name: '详情' }).click();
  const masterDrawer = page.getByRole('dialog', { name: 'master.alpha@example.test' });
  await masterDrawer.getByRole('button', { name: '解锁 GCP', exact: true }).waitFor();
  const writes = [];
  const recordWrite = req => { if (req.method() !== 'GET') writes.push(req.method()); };
  page.on('request', recordWrite);
  await masterDrawer.getByRole('button', { name: '自动化测试' }).click({ timeout: 3000 });
  const checks = page.getByRole('dialog', { name: '扫码状态自测' });
  assert.match(await checks.innerText(), /全部通过/);
  await checks.getByRole('button', { name: '关闭' }).click();
  page.off('request', recordWrite);
  assert.deepEqual(writes, []);
  const fixtureWindow = { dirId: 'fixture-roxy-window', windowName: '样例 Roxy 子号窗口', remark: 'fixture', sortNum: 8 };
  await page.route('**/api/roxy/windows', route => route.fulfill({
    json: { windows: [{ ...fixtureWindow, openStatus: 1, hasProxy: false, boundTo: null }] }
  }), { times: 1 });
  await masterDrawer.getByRole('button', { name: '绑定 Roxy 窗口', exact: true }).click();
  const roxyBind = page.getByRole('dialog', { name: '绑定 Roxy 窗口' });
  await roxyBind.getByLabel('查找窗口').fill(fixtureWindow.remark);
  await roxyBind.getByRole('radio', { name: new RegExp(fixtureWindow.windowName) }).check();
  const [bound] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/bind-container')),
    roxyBind.getByRole('button', { name: '绑定窗口', exact: true }).click(),
  ]);
  assert.deepEqual(bound.request().postDataJSON(), { dirId: fixtureWindow.dirId, windowName: fixtureWindow.windowName, syncNow: false });
  assert.equal((await bound.json()).dirId, fixtureWindow.dirId);
  await roxyBind.waitFor({ state: 'hidden' });
  await masterDrawer.getByText(fixtureWindow.windowName, { exact: true }).waitFor();
  await masterDrawer.getByRole('button', { name: '解绑 Roxy 窗口', exact: true }).click();
  const roxyUnbind = page.getByRole('dialog', { name: '解绑 Roxy 窗口' });
  await roxyUnbind.getByRole('button', { name: '确认解绑', exact: true }).click();
  await roxyUnbind.waitFor({ state: 'hidden' });
  await masterDrawer.getByText('未绑定 Roxy 窗口', { exact: true }).waitFor();

  await masterDrawer.getByRole('button', { name: '拉子号', exact: true }).click();
  const pull = page.getByRole('dialog', { name: '拉子号' });
  assert.equal(await pull.getByRole('checkbox', { name: '选择 child.river@example.test' }).isDisabled(), true);
  await pull.getByRole('checkbox', { name: '选择 child.morgan@example.test' }).check();
  const family = page.waitForResponse(res => /\/api\/accounts\/[^/]+\/family$/.test(new URL(res.url()).pathname));
  await pull.getByRole('button', { name: '确认邀请' }).click();
  const familyResult = await family;
  assert.equal(familyResult.ok(), true);
  const morgan = (await readAccounts()).find(account => account.email === 'child.morgan@example.test');
  assert.equal(morgan.parentEmail, 'master.alpha@example.test');
  assert.deepEqual(familyResult.request().postDataJSON(), { params: { childIds: [morgan.id] } });
  await pull.waitFor({ state: 'hidden' });
  await masterDrawer.getByRole('button', { name: '关闭', exact: true }).first().click();

  await nav.getByRole('link', { name: '自动化', exact: true }).click();
  await heading('自动化').waitFor();
  await page.getByRole('combobox', { name: '作用范围' }).selectOption('children');
  const automation = page.waitForResponse(res => new URL(res.url()).pathname === '/api/config' && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: '保存导入流水线' }).click();
  const automationSave = await automation;
  assert.equal(automationSave.ok(), true);
  assert.deepEqual(automationSave.request().postDataJSON(), { autoImport: { scope: 'children' } });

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
  console.log('管理后台浏览器通过。路由、侧栏、加载反馈、导入动作、归档恢复、设置独立保存与窄屏布局。');

  await checkSelfPasswordReset(browser, fixture);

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
  await qrPage.getByText('归属账号 0 个', { exact: true }).waitFor();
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
  await qrPage.getByText('归属账号 0 个', { exact: true }).waitFor();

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

  const blocked = await publicContext.request.get(fixture.baseUrl + '/accounts/children', { maxRedirects: 0 });
  assert.equal(blocked.status(), 403);
  await qrPage.getByRole('button', { name: '退出登录', exact: true }).click();
  await qrPage.waitForURL(fixture.baseUrl + '/login');
  assert.equal((await publicContext.request.get(fixture.baseUrl + '/api/qr-queue')).status(), 401);
  assert.deepEqual(qrErrors, []);
  console.log('扫码台浏览器通过。渠道登录、角色边界、二维码认领、加载提示、失败恢复和手机布局。');

  demo = await startFixtureServer({ distDir, demo: true });
  const demoContext = await browser.newContext({ viewport: { width: 390, height: 840 } });
  await demoContext.route('**/*', route => new URL(route.request().url()).origin === demo.baseUrl ? route.continue() : route.abort());
  const demoPage = await demoContext.newPage();
  demoPage.on('pageerror', error => errors.push(error.message));
  const demoNav = demoPage.getByRole('navigation', { name: '主导航' });
  await loginPage(demoPage, '/tasks?status=manual', fixtureCredentials, demo.baseUrl);
  const payment = demoPage.getByRole('row', { name: /关闭付款资料/ });
  await payment.getByText(/将在 90 秒内观察结果/).waitFor();
  assert.equal(await payment.getByRole('button').count(), 0);
  await demoPage.getByRole('combobox', { name: '任务状态' }).selectOption('qr-waiting');
  await demoPage.getByRole('link', { name: /批次 imp-demo-dec14/ }).click();
  await demoPage.waitForURL(url => url.searchParams.get('batch') === 'imp-demo-dec14');
  const steps = demoPage.getByRole('combobox', { name: '批次阶段' });
  await steps.selectOption('0');
  await demoPage.getByText('本批登录已经核对').waitFor();
  assert.equal(await demoPage.locator('tbody tr').count(), 1);
  await steps.selectOption('2');
  await demoPage.getByText('样例扫码结果等待系统复核', { exact: true }).waitFor();
  assert.equal(await demoPage.locator('tbody tr').count(), 2);

  await demoNav.getByRole('link', { name: '系统账号' }).click();
  await demoPage.getByRole('row', { name: /operator@example\.test/ }).waitFor();
  await demoNav.getByRole('link', { name: '渠道', exact: true }).click();
  await demoPage.getByLabel('搜索渠道').fill('east');
  const channelTable = demoPage.getByRole('table', { name: '渠道账号' });
  const eastRow = channelTable.getByRole('row', { name: /channel\.east@example\.test/ });
  await eastRow.waitFor();
  assert.equal(await channelTable.locator('tbody tr').count(), 1);
  const [reportResponse] = await Promise.all([
    demoPage.waitForResponse(response => new URL(response.url()).pathname === '/api/channels/scans'
      && new URL(response.url()).searchParams.has('from')),
    demoPage.getByRole('button', { name: '近 7 天', exact: true }).click(),
  ]);
  assert.equal(reportResponse.ok(), true);
  const daily = await reportResponse.json();
  assert.equal(daily.to, daily.today);
  assert.equal(daily.days.length, 7);
  await demoPage.getByRole('table', { name: '扫码日报' }).getByRole('row', { name: new RegExp(daily.from) }).waitFor();

  const [channelPage] = await Promise.all([
    demoPage.waitForEvent('popup'), eastRow.getByRole('link').click(),
  ]);
  channelPage.on('pageerror', error => errors.push(error.message));
  const cid = new URL(channelPage.url()).searchParams.get('cid');
  assert.ok(cid);
  await channelPage.getByText('渠道视图：channel.east@example.test', { exact: true }).waitFor();
  assert.equal(await channelPage.getByRole('link', { name: 'child.faye@example.test' }).count(), 0);
  const card = channelPage.getByRole('article').filter({ hasText: 'child.vera@example.test' });
  const singleQrUrl = new URL(await card.getByRole('link', { name: 'child.vera@example.test' }).getAttribute('href'), demo.baseUrl);
  assert.equal(singleQrUrl.searchParams.get('cid'), cid);
  const [claimResponse] = await Promise.all([
    channelPage.waitForResponse(response => new URL(response.url()).pathname.endsWith('/qr-claim')),
    card.getByRole('button', { name: '认领并显示二维码' }).click(),
  ]);
  assert.equal((await claimResponse.json()).owner, cid);
  const delegatedImage = card.getByRole('img');
  await delegatedImage.waitFor();
  await delegatedImage.evaluate(image => image.decode());
  assert.equal(new URL(await delegatedImage.getAttribute('src'), demo.baseUrl).searchParams.get('cid'), cid);
  await card.getByRole('button', { name: '释放', exact: true }).click();
  await card.getByRole('button', { name: '认领并显示二维码' }).waitFor();

  const singleQr = await demoContext.newPage();
  singleQr.on('pageerror', error => errors.push(error.message));
  await singleQr.goto(singleQrUrl.href);
  const [singleClaim] = await Promise.all([
    singleQr.waitForResponse(response => new URL(response.url()).pathname.endsWith('/qr-claim')),
    singleQr.getByRole('button', { name: '认领并显示二维码' }).click(),
  ]);
  assert.equal((await singleClaim.json()).owner, cid);
  const singleImage = singleQr.getByRole('img', {name:'child.vera@example.test 的验证二维码'});
  await singleImage.waitFor();
  await singleImage.evaluate(image => image.decode());
  const singleImageUrl = new URL(await singleImage.getAttribute('src'), demo.baseUrl);
  assert.equal(singleImageUrl.searchParams.get('cid'), cid);
  singleImageUrl.searchParams.delete('cid');
  assert.equal((await demoContext.request.get(singleImageUrl.href)).status(), 403);
  await singleQr.close();

  await channelPage.getByRole('link', { name: '看全部渠道' }).click();
  await channelPage.getByRole('link', { name: 'child.faye@example.test' }).waitFor();
  await channelPage.close();
  assert.equal(await demoPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('演示浏览器通过。付款观察、批次筛选、系统账号和渠道页面。');
} finally {
  await browser?.close();
  await demo?.stop();
  await fixture.stop();
}
