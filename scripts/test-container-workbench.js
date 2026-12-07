import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foogle-workbench-'));
process.env.GUGUGAGA_DB = path.join(dir, 'db.json');
const { Runner } = await import('../src/runner.js');
const { config } = await import('../src/config.js');
const { getAccount, patchAccount } = await import('../src/store.js');
config.statesDir = dir;
config.profilesDir = path.join(dir, 'profiles');
config.artifactsDir = path.join(dir, 'artifacts');
config.roxy = { baseUrl: '', apiKey: '' };
config.adspower = { baseUrl: '', apiKey: '' };
config.maxConcurrentInstances = 3;
const tick = () => new Promise((resolve) => setImmediate(resolve));
beforeEach((t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network call in offline test'); });
  const accounts = Object.fromEntries([['f', ''], ['e', ''], ['a', 'f'], ['b', 'f'], ['c', 'e']].map(([id, parentId]) =>
    [id, { id, role: parentId ? 'child' : 'master', parentId, email: `${id}@example.test` }]));
  fs.writeFileSync(process.env.GUGUGAGA_DB, JSON.stringify({ version: 2, seq: 1, accounts, proxies: {}, poolContainers: {} }));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// The row action takes its already-in-container branch. No credential submission, Roxy or network.
test('successful child login keeps the window and submits no follow-up action', async () => {
  const r = new Runner(), submitted = [];
  const shared = { goto: () => assert.fail('shared tab must not be touched') };
  const probe = { url: () => 'https://myaccount.google.com/u/1/', goto: async () => {}, close: async () => {},
    waitForFunction: async () => ({ jsonValue: async () => ({matches:true, authuser:1}), dispose: async () => {} }) };
  r.ensureSession = async () => ({ opened: true, session: { kind:'ads', profileOwner:{id:'f'}, sessionKey:'container:f', page:shared,
    context: { newPage: async () => probe } } });
  r.submit = (job) => submitted.push(job);
  const result = await r.doLogin({ ...getAccount('a'), password: 'fixture-only' });
  assert.equal(result.ok, true); assert.equal(result.keepOpen, true);
  assert.deepEqual(submitted, []); assert.equal(getAccount('a').status, 'logged_in');
});

test('one shared window is FIFO across children and childenv; an independent one can run, also after a failure', async () => {
  const r = new Runner(), starts = [], release = {};
  r.execute = async (j) => { starts.push(j.accountId); await new Promise((resolve, reject) => { release[j.accountId] = j.accountId === 'a' ? () => reject(Error('fixture')) : resolve; }); };
  for (const [accountId, action] of [['a','login'], ['b','shellunlock'], ['f','childenv'], ['c','login']]) r.submit({ accountId, action });
  assert.deepEqual(starts, ['a','c']); release.a(); await tick(); assert.deepEqual(starts, ['a','c','b']);
  release.b(); await tick(); assert.deepEqual(starts, ['a','c','b','f']); release.c(); release.f(); await tick(); assert.equal(r.active, 0);
});

test('scoped batch validates the whole selection before queuing; never expands empty ids; dedups in requested order', async () => {
  const r = new Runner(); r.pump = () => {};
  for (const [owner, act, ids] of [['f','login',[]], ['f','login',['a','c']], ['f','login',['a','f']], ['c','login',['a']], ['f','chain',['a']], ['f','login',['missing']]]) {
    assert.throws(() => r.submitContainerBatch(owner, act, ids)); assert.equal(r.jobs.size, 0);
  }
  const first = r.submitContainerBatch('f','login',['b','b','a']); assert.equal(first.queued, 2);
  assert.deepEqual(r.queue.map(j => [j.accountId, j.action, j.params.containerParent]), [['b','login','f'],['a','login','f']]);
  const dup = r.submitContainerBatch('f','login',['a']); assert.equal(dup.queued, 0); assert.equal(dup.skipped.length, 1);
  await patchAccount('b', { screen: { state: 'dead' } });
  assert.equal(r.submitContainerBatch('f','shellunlock',['b']).queued, 0);
  await patchAccount('a', { parentId: 'e' });
  r.ensureSession = () => assert.fail('must not open a browser for a reparented account');
  const gone = await r.handle('login', getAccount('a'), r.queue[1]); assert.equal(gone.ok, false); assert.match(gone.detail, /归属|不属/);
});

function browser() {
  const pages = [];
  const context = { async newPage() { let url = 'about:blank'; const p = Object.assign(new EventEmitter(), {
    goto: async u => { url = u; p.visits.push(u); }, url: () => url, close: async () => { p.closed = true; p.emit('close'); },
    isClosed: () => !!p.closed, bringToFront: async () => {}, visits: [], closed: false }); pages.push(p); return p; } };
  return { context, pages };
}
async function step(options) { const { runContainerStep } = await import('../src/container-workbench.js'); return runContainerStep({ email: 'a@example.test', readText: async () => '', ...options }); }
const mine = [{email:'other@example.test', authuser:0}, {email:'a@example.test', authuser:1}];
test('already signed in: no prompt and no Shell navigation; an absent Shell session never falls back to default', async () => {
  for (const [action, sessions, ok] of [['login',mine,true], ['shellunlock',mine.slice(0,1),false]]) {
    const { context, pages } = browser(); const result = await step({ context, action, readSessions: async () => sessions, confirm: () => assert.fail('no prompt expected') });
    assert.equal(result.ok, ok); assert.equal(pages[0].closed, true); assert.deepEqual(pages[0].visits, []);
  }
});
test('interactive login uses the official page; acknowledgement without the exact email does not count', async () => {
  for (const [afterLogin, ok] of [[mine,true], [mine.slice(0,1),false]]) {
    const { context, pages } = browser(); let scans = 0;
    const result = await step({ action:'login', context, readSessions: async () => ++scans === 1 ? [] : afterLogin, confirm: async () => 'done' });
    assert.equal(result.ok, ok); assert.equal(new URL(pages[0].visits[0]).origin, 'https://accounts.google.com');
    assert.notEqual(pages[0], pages[1]); assert.equal(pages[1].closed, true);
  }
});
test('manual Shell addresses the signed-in child, never writes Antigravity; disabled/identity changes/skip cannot pass', async () => {
  for (const [text, decision, post, expected] of [['Cloud Shell terminal', 'done', mine, true], ['', 'done', mine, false], ['Cloud Shell is loading', 'done', mine, false], ['Verify your info', 'done', mine,false], ['Your session was terminated', 'done', mine,false], ['Cloud Shell terminal', 'done', [{email:'a@example.test',authuser:0}],false], ['', 'skip', mine,false]]) {
    const {context,pages} = browser(); let scans = 0;
    const r = await step({ action:'shellunlock', context, readSessions: async () => ++scans === 1 ? mine : post,
      confirm: async () => decision, readText: async () => text });
    assert.equal(r.ok, expected); const u = new URL(pages[0].visits[0]); assert.equal(u.origin,'https://shell.cloud.google.com'); assert.equal(u.searchParams.get('authuser'),'1');
    if (expected) assert.equal(r.source,'operator'); assert.equal(r.unlock,undefined);
  }
});
test('a manual step holds until answered, is owner-scoped, handled once and released on tab close', async () => {
  const r = new Runner(); const {context} = browser(); const p = await context.newPage();
  const job = {id:'123', state:'running'}; const promise = r.waitForOperator(job, 'f', 'prompt', p);
  assert.ok(job.manual); assert.equal(r.answerManual('e',job.id,'done'),false); assert.equal(r.answerManual('f',job.id,'yes'),false);
  assert.equal(r.answerManual('f',job.id,'skip'),true); assert.equal(await promise,'skip'); assert.ok(!job.manual);
  assert.equal(r.answerManual('f',job.id,'done'),false);
  const again = r.waitForOperator(job,'f','prompt',p); await p.close(); assert.equal(await again,'closed'); assert.ok(!job.manual);
});

test('the master opening its own childenv must resolve the same container as a bound child, not a personal profile', async () => {
  const { profileTarget } = await import('../src/browser.js');
  const master = getAccount('f'), child = getAccount('a');
  const opts = { profileOwner: master, profileField: 'childrenProfileId', sessionKey:'container:f' };
  assert.deepEqual(profileTarget(master, opts), profileTarget(child, opts));
  assert.equal(profileTarget(master, opts).isContainer, true);
  assert.equal(profileTarget(master, {}).isContainer, false);
  assert.throws(() => profileTarget(child, { ...opts, sessionKey:'container:e' }));
});

test('old ownerless, foreign or externally attached windows cannot be used as the scoped workbench', async () => {
  const r = new Runner(), account = getAccount('a');
  for (const bad of [{profileOwner:{id:'e'},sessionKey:'container:f'}, {profileOwner:{id:'f'},sessionKey:'f'}, {profileOwner:{id:'f'},sessionKey:'container:f',kind:'attach'}]) {
    r.ensureSession = async () => ({ session:{...bad, context:{newPage: () => assert.fail('wrong context')}} });
    const result = await r.doContainerWorkbench(account, {id:'j', action:'login'}); assert.equal(result.ok,false);
  }
});

test('refreshing the recent job list cannot hide a running task that needs an answer', () => {
  const r = new Runner(); r.pump = () => {};
  const manual = r.submit({accountId:'a',action:'login'}); manual.state='running'; manual.manual={parentId:'f',message:'fixture'};
  r.submit({accountId:'b',action:'login'}); r.submit({accountId:'c',action:'login'});
  assert.equal(r.jobList(1)[0].id,manual.id);
});

test('single-child Shell jobs also pin their owner so a release cannot dispatch a different flow', async () => {
  const r = new Runner(); r.pump = () => {};
  const j = r.submit({accountId:'a',action:'shellunlock'});
  assert.equal(j.params.containerParent,'f');
  await patchAccount('a',{role:'standalone',parentId:'',parentEmail:''});
  r.doShellUnlock = () => assert.fail('a detached child must not run an independent action');
  assert.equal((await r.handle(j.action,getAccount('a'),j)).ok,false);
});

test('human login advances to identity recheck when the official account page loads, never just because it is in a query string', async () => {
  const r=new Runner(); const {context}=browser(); const p=await context.newPage();
  await p.goto('https://accounts.google.com/signin?continue=https://myaccount.google.com/');
  const job={id:'arrival',action:'login',state:'running'}; const wait = r.waitForOperator(job,'f','fixture',p);
  try {
    p.emit('load'); assert.ok(job.manual);
    await p.goto('https://myaccount.google.com/'); p.emit('load');
    assert.equal(job.manual,undefined); assert.equal(await wait,'done'); assert.equal(p.listenerCount('load'),0);
  } finally { r.answerManual('f',job.id,'skip'); }
});

test('skipping a workbench item closes only its unfinished new tab', async () => {
  const {context,pages}=browser(); const other=await context.newPage();
  const r=await step({action:'login',context,readSessions:async()=>[],confirm:async()=> 'skip'});
  assert.equal(r.ok,false); assert.equal(other.closed,false); assert.equal(pages[1].closed,true);
});

test('stop all drops queued workbench items and releases manual waits rather than reopening the container', async () => {
  const r = new Runner(); r.pump = () => {};
  r.submitContainerBatch('f','login',['a','b']); const [current, queued] = r.queue; r.queue.shift(); current.state='running';
  const {context}=browser(), page=await context.newPage(); const wait=r.waitForOperator(current,'f','fixture',page);
  try {
    await r.stopAll(); assert.equal(r.queue.length,0); assert.equal(queued.state,'cancelled'); assert.equal(await wait,'stopped');
    assert.equal(r.submitContainerBatch('f','login',['b']).queued,1);
  } finally { r.answerManual('f',current.id,'skip'); }
});

test('Runner records an explicitly confirmed shell in agy.shell only, preserving unrelated onboarding data', async () => {
  const r=new Runner(); await patchAccount('a',{agy:{unlock:{state:'eligible'},state:'unknown'}});
  // Synthetic pages serve one signed-in account at index 0; never connect to a browser or network.
  const context = { async newPage() { let url='about:blank'; return {
    goto: async u => { url=u.includes('myaccount.google.com/?authuser=1') ? 'https://accounts.google.com/signin' : u; },
    url:()=>url, isClosed:()=>false, bringToFront:async()=>{}, close:async()=>{},
    evaluate:async()=>url.startsWith('https://shell.cloud.google.com/') ? 'Cloud Shell Terminal' : 'a@example.test' }; } };
  r.ensureSession=async()=>({opened:false,session:{context,profileOwner:{id:'f'},sessionKey:'container:f',kind:'ads'}});
  r.waitForOperator=async()=> 'done';
  const result=await r.handle('shellunlock',getAccount('a'),{id:'work',action:'shellunlock',params:{containerParent:'f'}});
  assert.equal(result.ok,true); assert.equal(getAccount('a').agy.shell.source,'operator'); assert.equal(getAccount('a').agy.shell.state,'clean');
  assert.deepEqual(getAccount('a').agy.unlock,{state:'eligible'}); assert.equal(getAccount('a').agy.state,'unknown'); assert.equal(r.jobs.size,0);
});

test('an unavailable container fails its Shell job without overwriting a confirmed login or onboarding state', async () => {
  const old = { browserMode: config.browserMode, proxy: config.proxy };
  const onboarding = { unlock: { state: 'eligible' } };
  await patchAccount('a', { status: 'logged_in', statusDetail: '邮箱已核对', lastLoginAt: 42, agy: onboarding });
  const r = new Runner(); r.pump = () => {};
  try {
    // With no proxy in the synthetic master, the required-proxy guard stops before any browser/network I/O.
    config.browserMode = 'sidecar';
    config.proxy = { ...old.proxy, requireForLogin: true };
    const { jobs: [id] } = r.submitContainerBatch('f', 'shellunlock', ['a']);
    const job = await r.execute(r.jobs.get(id));
    assert.equal(job.state, 'failed'); assert.match(job.error, /代理/);
    const child = getAccount('a');
    assert.equal(child.status, 'logged_in'); assert.equal(child.statusDetail, '邮箱已核对');
    assert.equal(child.lastLoginAt, 42); assert.deepEqual(child.agy, onboarding);
  } finally { Object.assign(config, old); }
});

test('a failed workbench tab never takes screenshots or reads DOM from another open child tab', async () => {
  const { liveSessions } = await import('../src/browser.js');
  const captures = [], other = { isClosed: () => false, screenshot: async () => { captures.push('screenshot'); },
    evaluate: async () => { captures.push('dom'); return 'fixture'; } };
  const context = { pages: () => [other], newPage: async () => { throw Error('fixture tab unavailable'); } };
  const session = { sessionKey: 'container:f', profileOwner: getAccount('f'), kind: 'ads', context, page: other };
  const r = new Runner(); r.pump = () => {}; r.ensureSession = async () => ({ session, opened: false });
  liveSessions.set(session.sessionKey, session);
  try {
    const { jobs: [id] } = r.submitContainerBatch('f', 'login', ['a']);
    assert.equal((await r.execute(r.jobs.get(id))).state, 'failed');
    assert.deepEqual(captures, []);
  } finally { liveSessions.delete(session.sessionKey); }
});

test('detectBoundPhoneChallenge identifies bound-phone verification and never false-positives on new-phone or verify pages', async () => {
  const { detectBoundPhoneChallenge } = await import('../src/container-workbench.js');
  // 命中：既有手机号 / 设备 URL
  for (const url of [
    'https://accounts.google.com/v3/signin/challenge/ipp?TL=abc',
    'https://accounts.google.com/v3/signin/challenge/kpp?TL=abc',
    'https://accounts.google.com/v3/signin/challenge/dp?TL=abc',
    'https://accounts.google.com/v3/signin/challenge/az?TL=abc'
  ]) {
    assert.equal(detectBoundPhoneChallenge(url, '').matched, true, url);
  }
  // 命中：中英文掩码手机号 & 确认既有手机号文案
  for (const [url, text] of [
    ['https://accounts.google.com/uplevelingstep/selection?TL=x', 'Choose a way to verify\nGet a verification code at (•••) •••-••12'],
    ['https://accounts.google.com/uplevelingstep/selection?TL=x', '选择验证方式\n获取短信验证码，接收号码：(•••) •••-••89'],
    ['https://accounts.google.com/v3/signin/challenge/iap?TL=x', 'Confirm the phone number you provided in your security settings: +1 •••-•••-••34'],
    ['https://accounts.google.com/v3/signin/challenge/iap?TL=x', '确认您在安全设置中提供的电话号码'],
    ['https://accounts.google.com/v3/signin/challenge/iap?TL=x', '向尾号为 56 的手机发送验证码']
  ]) {
    assert.equal(detectBoundPhoneChallenge(url, text).matched, true, text);
  }
  // 不误杀：正常输新手机号页 / 填码页（可能回显新号掩码）/ 正常 selection / 掩码邮箱
  for (const [url, text] of [
    ['https://accounts.google.com/v3/signin/challenge/iap?TL=x', 'Enter your phone number\nGet a verification code sent to your phone'],
    ['https://accounts.google.com/v3/signin/challenge/iap/verify?TL=x', 'Enter the 6-digit code sent to (•••) •••-••90'],
    ['https://accounts.google.com/uplevelingstep/selection?TL=x', 'Scan a QR code\nVerify your phone number'],
    ['https://accounts.google.com/uplevelingstep/selection?TL=x', 'Verify your phone number\nRecovery email: ab•••12@gmail.com']
  ]) {
    assert.equal(detectBoundPhoneChallenge(url, text).matched, false, `${url} | ${text}`);
  }
});

test('runContainerStep never closes the last remaining tab in a shared container window', async () => {
  const pages = [];
  const context = {
    pages: () => pages,
    async newPage() {
      let url = 'about:blank';
      const p = Object.assign(new EventEmitter(), {
        goto: async (u) => { url = u; },
        url: () => url,
        close: async () => { p.closed = true; },
        isClosed: () => Boolean(p.closed),
        bringToFront: async () => {},
        closed: false
      });
      pages.push(p);
      return p;
    }
  };
  const { runContainerStep } = await import('../src/container-workbench.js');
  const res = await runContainerStep({
    action: 'shellunlock',
    email: 'a@example.test',
    context,
    confirm: () => assert.fail('no prompt expected'),
    readText: async () => ''
  });
  assert.equal(res.ok, false);
  assert.equal(pages.filter((p) => !p.closed).length, 1, '应恰好保留 1 个存活标签页');
  assert.equal(pages[0].closed, false, '唯一存活标签页不得关闭，防止整窗退出');
});
