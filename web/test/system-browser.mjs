import assert from 'node:assert/strict';

export async function checkSelfPasswordReset(browser, fixture) {
  const credentials = { email: 'self-reset-staff@example.test', password: 'fixture-self-reset-initial' };
  const created = await fixture.request('/api/users', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...credentials, role: 'admin' }),
  });
  assert.equal(created.status, 200);

  const context = await browser.newContext();
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.baseUrl ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.clock.install();
    const route = fixture.baseUrl + '/app/users';
    await page.goto(route);

    async function signIn(password) {
      await page.getByLabel('邮箱', { exact: true }).fill(credentials.email);
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.waitForURL(route);
    }

    await signIn(credentials.password);
    const self = page.getByRole('row').filter({ hasText: credentials.email });
    await self.getByRole('button', { name: '重置密码' }).click();
    const reset = page.getByRole('dialog', { name: '重置密码' });
    const password = 'fixture-self-reset-updated';
    await reset.getByLabel('新密码').fill(password);
    const [expiredOverview] = await Promise.all([
      page.waitForResponse(response => response.url() === fixture.baseUrl + '/api/overview' && response.status() === 401),
      (async () => {
        await Promise.all([
          page.waitForResponse(response => response.request().method() === 'PATCH'
            && new URL(response.url()).pathname.startsWith('/api/users/') && response.status() === 200),
          reset.getByRole('button', { name: '确认重置' }).click(),
        ]);
        await page.clock.fastForward(31_000);
      })(),
    ]);
    await expiredOverview.finished();
    const [session] = await Promise.all([
      page.waitForResponse(response => response.url() === fixture.baseUrl + '/api/auth/me'),
      page.evaluate(() => window.dispatchEvent(new Event('visibilitychange'))),
    ]);
    assert.equal((await session.json()).user, null);

    const result = page.getByRole('dialog', { name: '密码已重置' });
    assert.equal(await result.getByLabel('新密码').inputValue({ timeout: 3000 }), password);
    assert.equal(page.url(), route);
    await result.getByRole('button', { name: '重新登录' }).click();
    await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === '/app/users');
    await signIn(password);
    await self.getByText('当前登录', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('新密码').count(), 0);

    assert.equal((await page.request.post(fixture.baseUrl + '/api/auth/logout')).status(), 200);
    await Promise.all([
      page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === '/app/users'),
      page.clock.fastForward(16_000),
    ]);
  } finally {
    await context.close();
  }
}
