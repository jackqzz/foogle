import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

// Exercise the real route handler without binding a port or bootstrapping the user's db/settings.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'foogle-panel-'));
after(() => fs.rmSync(tmp, {recursive:true, force:true}));
fs.cpSync(new URL('../src/',import.meta.url),path.join(tmp,'src'),{recursive:true});
fs.writeFileSync(path.join(tmp,'package.json'),'{"type":"module"}');
fs.mkdirSync(path.join(tmp,'data')); process.env.GUGUGAGA_DB = path.join(tmp,'data','db.json');
const fixtures = [['f',''],['e',''],['a','f'],['b','f'],['c','e']].map(([id,parentId])=>({id,parentId,role:parentId?'child':'master',email:`${id}@example.test`,password:'secret-fixture',totp:'secret-fixture',proxy:'',createdAt:id==='b'?1:2}));
/* 2026-12-14 登录体系：全站要求会话 Cookie。夹具里放一个超管 + 一个永久会话，
   request() 默认带上它，路由层才能进到业务分支。 */
const TEST_SESSION = 'f'.repeat(64);
const TEST_USER = { id: 'TestUser00000001', email: 'test@example.test', role: 'super', passwordHash: 'x', createdAt: 1, updatedAt: 1 };
fs.writeFileSync(process.env.GUGUGAGA_DB,JSON.stringify({
  version:2,seq:1,
  accounts:Object.fromEntries(fixtures.map(a=>[a.id,a])),
  proxies:{},
  users:{ [TEST_USER.id]: TEST_USER },
  sessions:{ [TEST_SESSION]: { userId: TEST_USER.id, createdAt: Date.now(), expiresAt: Date.now() + 3600_000, ua: 'test' } }
}));
const {runner} = await import(pathToFileURL(path.join(tmp,'src/runner.js')));
runner.pump = () => {}; // No jobs touch a browser in this test.
let handler;
const original = http.createServer;
try {
  http.createServer = fn => { handler = fn; return {listen() {},close() {}}; };
  await import(pathToFileURL(path.join(tmp,'src/server.js')));
} finally { http.createServer = original; }
async function request(method,url,body) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method, url,
    headers:{ host:'local.test', cookie:`foogle_sid=${TEST_SESSION}`, accept:'application/json' }
  });
  let status, value;
  await handler(req,{writeHead(code){status=code;},end(buf){value=JSON.parse(String(buf));}});
  return {status,...value};
}

test('detail roster is ordered, confined to the requested parent, independent of dashboard filters, and secret-free', async () => {
  const {account} = await request('GET','/api/accounts/f?q=no-such-email');
  assert.deepEqual(account.containerChildren.map(k => k.id),['b','a']);
  for (const k of account.containerChildren) {
    assert.equal(k.parentId,'f'); for(const key of ['password','totp','recovery','proxy','agy']) assert.ok(!(key in k));
  }
  assert.equal((await request('GET','/api/accounts/a')).account.containerChildren,undefined);
});

test('HTTP batch endpoints queue only the specified task and the specified children; bad requests never expand selection', async () => {
  const url = '/api/accounts/f/container-batch';
  for (const body of [{action:'login'}, {action:'login',ids:[]},{action:'login',ids:['a','c']},{action:'chain',ids:['a']}]) {
    assert.equal((await request('POST',url,body)).status,400); assert.equal(runner.queue.length,0);
  }
  const login = await request('POST',url,{action:'login',ids:['a','b']}); assert.equal(login.status,200); assert.equal(login.queued,2);
  assert.deepEqual(runner.queue.map(j=>j.action),['login','login']);
  const shell = await request('POST',url,{action:'shellunlock',ids:['b']}); assert.equal(shell.queued,1);
  const dup = await request('POST',url,{action:'shellunlock',ids:['b']}); assert.equal(dup.queued,0); assert.equal(dup.skipped.length,1);
  assert.equal((await request('POST','/api/accounts/0/container-batch',{action:'login',ids:['a']})).status,404);
});

test('HTTP operator acknowledgement is explicit, single-use and cannot be sent from another master', async () => {
  const page = Object.assign(new EventEmitter(),{isClosed:()=>false});
  const job={id:'123abc',accountId:'a',state:'running'};
  const wait=runner.waitForOperator(job,'f','fixture',page);
  try {
    const endpoint=(owner)=>`/api/accounts/${owner}/container-jobs/${job.id}/answer`;
    assert.equal((await request('POST',endpoint('e'),{answer:'done'})).status,409);
    assert.equal((await request('POST',endpoint('f'),{answer:'different'})).status,400);
    assert.equal((await request('POST',endpoint('f'),{answer:'skip'})).status,200); assert.equal(await wait,'skip');
    assert.equal((await request('POST',endpoint('f'),{answer:'done'})).status,409);
  } finally { runner.answerManual('f',job.id,'skip'); }
});

test('drawer selection survives refresh, follows roster order, excludes dead/foreign accounts and resets on another master', async () => {
  const { ContainerSelection, containerMarkup, manualPromptHtml } = await import('./fixtures/legacy-console/container-workbench.js');
  const pick=new ContainerSelection(); const kids=[{id:'a',parentId:'f',email:'a@example.test'},{id:'b',parentId:'f',email:'b@example.test'},{id:'0',parentId:'f',email:'dead@example.test',dead:true}, {id:'c',parentId:'e',email:'foreign@example.test'}];
  pick.sync('f',kids); pick.toggle('b',true); pick.toggle('a',true); assert.deepEqual(pick.ids(),['a','b']);
  pick.all(false); pick.toggle('b',true); pick.sync('f',kids); assert.deepEqual(pick.ids(),['b']);
  const esc = s => String(s ?? '').replaceAll('<','&lt;');
  const html = containerMarkup({id:'f',containerChildren:kids},pick,[],esc);
  assert.match(html,/data-container-all/); assert.match(html,/data-container-action="login"/); assert.match(html,/data-container-action="shellunlock"/); assert.doesNotMatch(html,/foreign@example/);
  pick.all(true); pick.sync('f',[{...kids[0],dead:true},kids[1]]); assert.deepEqual(pick.ids(),['b']);
  pick.sync('e',kids); assert.deepEqual(pick.ids(),[]); pick.all(true); assert.deepEqual(pick.ids(),['c']);
  const prompt=manualPromptHtml({id:'123',action:'login',state:'running',manual:{parentId:'f',message:'<foo'}},esc);
  assert.match(prompt,/data-container-answer="done"/); assert.match(prompt,/data-container-answer="skip"/); assert.match(prompt,/&lt;foo/);
});

test('a later queued Shell job does not hide the current login confirmation for the same child', async () => {
  const {ContainerSelection,containerMarkup} = await import('./fixtures/legacy-console/container-workbench.js');
  const acc={id:'f',containerChildren:[{id:'a',parentId:'f',email:'a@example.test'}]};
  const jobs=[{id:'2',accountId:'a',action:'shellunlock',state:'queued',params:{containerParent:'f'}},
    {id:'1',accountId:'a',action:'login',state:'running',manual:{parentId:'f',message:'fixture'}}];
  assert.match(containerMarkup(acc,new ContainerSelection(),jobs,String),/data-container-job="1"/);
});

test('actual drawer event handlers post explicit scoped selections independently, even when the dashboard data is empty', async () => {
  const vm = await import('node:vm'); const helpers = await import('./fixtures/legacy-console/container-workbench.js');
  const html = fs.readFileSync(new URL('./fixtures/legacy-console/index.html',import.meta.url),'utf8');
  const src = fs.readFileSync(new URL('./fixtures/legacy-console/app.js',import.meta.url),'utf8');
  const element = () => ({ listeners: {}, innerHTML:'', dataset:{}, classList:{add(){},remove(){},toggle(){}},
    addEventListener(name,fn) { (this.listeners[name] ||= []).push(fn); },
    emit(name,target) { for(const fn of this.listeners[name]||[]) fn({target}); },
    querySelector() { return null; }, querySelectorAll() { return []; } });
  const nodes = new Map([...html.matchAll(/\bid="([\w-]+)"/g)].map(m=>['#'+m[1],element()]));
  nodes.set('#drawer-container',element());
  const document = { ...element(), querySelector: s => nodes.get(s) || null, createElement: element };
  const calls=[];
  const fetch = async (url, opts={}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    const data=await request(opts.method || 'GET',url,body);
    if(opts.method==='POST') calls.push([url,body]);
    return {ok:data.status<400,status:data.status,json:async()=>data};
  };
  const scope={...helpers,document,fetch,setTimeout:()=>0,clearTimeout(){},console,URLSearchParams, URL};
  // Exercise app.js itself, replacing only the module loader and page startup (no DOM/browser dependencies).
  vm.runInNewContext(src.replace(/^import [^;]+;\n/,'').replace(/\nboot\(\);\s*$/,'\nglobalThis.panel = {bind,openDrawer,refreshDrawer,closeDrawer};'),scope);
  scope.panel.bind(); await scope.panel.openDrawer('f'); const drawer=nodes.get('#drawer'),root=nodes.get('#drawer-container');
  assert.match(root.innerHTML,/已选 0 \/ 2/);
  const selectAll = () => drawer.emit('change',{checked:true,matches:s=>s==='[data-container-all]'});
  const button = action => ({dataset:{containerAction:action},closest(s){return s==='button[data-container-action]' ? this : null;}});
  selectAll(); await scope.panel.refreshDrawer(); assert.match(root.innerHTML,/已选 2 \/ 2/);
  drawer.emit('click',button('login')); await new Promise(setImmediate);
  assert.deepEqual(calls,[['/api/accounts/f/container-batch',{action:'login',ids:['b','a']}]]);
  drawer.emit('click',button('shellunlock')); await new Promise(setImmediate);
  assert.deepEqual(calls[1],['/api/accounts/f/container-batch',{action:'shellunlock',ids:['b','a']}]);
  scope.panel.closeDrawer(); await scope.panel.openDrawer('e'); assert.match(root.innerHTML,/已选 0 \/ 1/);
  selectAll(); drawer.emit('click',button('login')); await new Promise(setImmediate);
  assert.deepEqual(calls[2],['/api/accounts/e/container-batch',{action:'login',ids:['c']}]);
});

test('family invite endpoints and drawer invite button invite ONLY explicitly selected children, never all container children', async () => {
  runner.queue.length = 0; runner.jobs.clear();
  // 1) POST /api/batch family: 勾选单个子号 a → 只邀请 a@example.test（不包含同容器的 b）
  const r1 = await request('POST', '/api/batch', { action: 'family', ids: ['a'] });
  assert.equal(r1.status, 200);
  assert.equal(r1.queued, 1);
  assert.equal(r1.jobs[0].accountId, 'f');
  assert.deepEqual(r1.jobs[0].params.invitees, ['a@example.test']);
  assert.equal(r1.jobs[0].params.explicitInvitees, true);
  runner.queue.length = 0; runner.jobs.clear();

  // 2) POST /api/batch family: 只传母号 f 或空 ids → 拒绝，不兜底邀请全容器
  assert.equal((await request('POST', '/api/batch', { action: 'family', ids: ['f'] })).status, 400);
  assert.equal((await request('POST', '/api/batch', { action: 'family', ids: [] })).status, 400);
  assert.equal(runner.queue.length, 0);

  // 3) POST /api/accounts/f/family: 校验 childIds 归属，只邀请选中的子号 b；跨母号子号 c 被拒
  assert.equal((await request('POST', '/api/accounts/f/family', { params: { childIds: ['c'] } })).status, 400);
  assert.equal((await request('POST', '/api/accounts/f/family', { params: { childIds: [] } })).status, 400);
  assert.equal(runner.queue.length, 0);

  const r2 = await request('POST', '/api/accounts/f/family', { params: { childIds: ['b'] } });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.job.params.invitees, ['b@example.test']);
  assert.equal(r2.job.params.explicitInvitees, true);
  runner.queue.length = 0; runner.jobs.clear();

  // 4) 对单个子号调 POST /api/accounts/a/family（邀请并加入）：自动重定向到所属母号 f 且仅包含 a
  const r3 = await request('POST', '/api/accounts/a/family', { params: {} });
  assert.equal(r3.status, 200);
  assert.equal(r3.job.accountId, 'f');
  assert.deepEqual(r3.job.params.invitees, ['a@example.test']);
  assert.equal(r3.job.params.explicitInvitees, true);
  runner.queue.length = 0; runner.jobs.clear();

  // 5) 顶栏已合并为单一「邀请并加入」按钮，移除分离的批量「接受邀请」按钮
  const html = fs.readFileSync(new URL('./fixtures/legacy-console/index.html', import.meta.url), 'utf8');
  assert.match(html, /data-batch="family"[^>]*>邀请并加入<\/button>/);
  assert.doesNotMatch(html, /data-batch="familyaccept"/);

  // 6) doFamily 空名单直接拒绝，绝不兜底拉出全容器子号
  const emptyRes = await runner.doFamily({ id: 'f', role: 'master', email: 'f@example.test' }, { params: { explicitInvitees: true, invitees: [] } });
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.detail, /未选择|勾选/);
});

test('hideDead filter toggle is enabled by default, hides dead and captcha children, updates counts and prunes selection', async () => {
  const vm = await import('node:vm');
  const helpers = await import('./fixtures/legacy-console/container-workbench.js');
  const html = fs.readFileSync(new URL('./fixtures/legacy-console/index.html', import.meta.url), 'utf8');
  const src = fs.readFileSync(new URL('./fixtures/legacy-console/app.js', import.meta.url), 'utf8');
  const element = () => ({
    listeners: {}, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false, dataset: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, v) { v === undefined ? (this._s.has(c) ? this._s.delete(c) : this._s.add(c)) : (v ? this._s.add(c) : this._s.delete(c)); } },
    setAttribute() {}, addEventListener(n, fn) { (this.listeners[n] ||= []).push(fn); },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const nodes = new Map([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => ['#' + m[1], element()]));
  const document = { ...element(), querySelector: (s) => nodes.get(s) || null, querySelectorAll: () => [], createElement: element };
  const scope = { ...helpers, document, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }), setTimeout: () => 0, clearTimeout() {}, console, URLSearchParams, URL };
  vm.runInNewContext(src.replace(/^import [^;]+;\n/, '').replace(/\nboot\(\);\s*$/, '\nglobalThis.ui = { state, bind, rebuildModel, renderAll, buildRows };'), scope);
  const { state, bind, rebuildModel, renderAll, buildRows } = scope.ui;
  bind();
  assert.equal(state.hideDead, true, '默认启用隐藏死号/人机');

  const master = { id: 'm1', role: 'master', email: 'm1@example.test', status: 'logged_in' };
  const okChild = { id: 'c1', role: 'child', parentId: 'm1', email: 'ok@example.test', status: 'logged_in', screen: { state: 'ok' } };
  const deadChild = { id: 'c2', role: 'child', parentId: 'm1', email: 'dead@example.test', status: 'dead', screen: { state: 'dead', reason: 'captcha' } };
  const capChild = { id: 'c3', role: 'child', parentId: 'm1', email: 'cap@example.test', status: 'captcha', screen: { state: 'unknown' } };
  state.serverTree = true;
  state.treeData = [{ master, children: [okChild, deadChild, capChild] }];
  state.accounts = [master, okChild, deadChild, capChild];
  rebuildModel();

  // 外层母号行：钻取按钮显示可用子号 1，顶栏按钮显示 (2)
  renderAll();
  assert.match(nodes.get('#rows').innerHTML, /子号 1 ›/);
  assert.equal(nodes.get('#btn-hide-dead').textContent, '✓ 隐藏死号/人机 (2)');

  // 钻入母号子页：只展示 okChild，deadChild 与 capChild 被隐藏
  state.masterView = 'm1';
  renderAll();
  assert.deepEqual(Array.from(buildRows(), (r) => r.acc.id), ['c1']);

  // 点击切换关闭过滤：3 个子号全部可见
  nodes.get('#btn-hide-dead').onclick();
  assert.equal(state.hideDead, false);
  assert.deepEqual(Array.from(buildRows(), (r) => r.acc.id), ['c1', 'c2', 'c3']);

  // 勾选死号后重新开启过滤：死号从 selected 中自动剔除，防止跨隐身行误操作
  state.selected.add('c1');
  state.selected.add('c2');
  nodes.get('#btn-hide-dead').onclick();
  assert.equal(state.hideDead, true);
  assert.deepEqual(Array.from(state.selected), ['c1']);
});

test('POST /api/accounts/mark-dead manually marks and restores dead state, cancels queued jobs, and enforces DEAD_GATE', async () => {
  runner.queue.length = 0; runner.jobs.clear();
  // 空 ids 拒绝提交，绝不误标
  assert.equal((await request('POST', '/api/accounts/mark-dead', { ids: [] })).status, 400);

  // 先给 a 排一条 login 任务，再手动标记死号 → 排队任务被清理、状态与 screen 同步置为 dead(manual)
  runner.submit({ accountId: 'a', action: 'login' });
  assert.equal(runner.queue.length, 1);

  const m1 = await request('POST', '/api/accounts/mark-dead', { ids: ['a'], dead: true, reason: '人工核验废号' });
  assert.equal(m1.status, 200);
  assert.equal(m1.dead, true);
  assert.equal(m1.updated, 1);
  assert.equal(runner.queue.length, 0, '标死后应自动清退该账号的排队任务');

  const detailDead = (await request('GET', '/api/accounts/a')).account;
  assert.equal(detailDead.status, 'dead');
  assert.equal(detailDead.screen?.state, 'dead');
  assert.equal(detailDead.screen?.reason, 'manual');

  // 死号门禁生效：凭据动作直接被拦截
  const gated = await runner.handle('agauth', detailDead, { id: 'j-dead', action: 'agauth', params: {} });
  assert.equal(gated.ok, false);
  assert.equal(gated.dead, true);

  // 解除死号标记：恢复为可操作状态，不再被死号门禁拦截
  const u1 = await request('POST', '/api/accounts/mark-dead', { ids: ['a'], dead: false });
  assert.equal(u1.status, 200);
  assert.equal(u1.dead, false);
  const detailAlive = (await request('GET', '/api/accounts/a')).account;
  assert.notEqual(detailAlive.status, 'dead');
  assert.equal(detailAlive.screen?.state, 'unknown');
});

test('POST /api/accounts/:id/bind-container binds and unbinds existing Roxy container window by name/dirId and queues childenv sync', async () => {
  runner.queue.length = 0; runner.jobs.clear();
  // 子号不允许绑容器
  assert.equal((await request('POST', '/api/accounts/a/bind-container', { dirId: 'dir-1', windowName: '测试子号窗' })).status, 400);
  // 空参数拒绝
  assert.equal((await request('POST', '/api/accounts/f/bind-container', {})).status, 400);

  // 母号绑定指定 Roxy 窗口并触发 childenv 自动同步
  const b1 = await request('POST', '/api/accounts/f/bind-container', {
    dirId: '1510ce36e8852206d95b1af35f207e10',
    windowName: '鞠神母号子号-noi31082560@gmail.com',
    syncNow: true
  });
  assert.equal(b1.status, 200);
  assert.equal(b1.dirId, '1510ce36e8852206d95b1af35f207e10');
  assert.equal(b1.windowName, '鞠神母号子号-noi31082560@gmail.com');
  assert.equal(b1.syncQueued, true);
  assert.equal(runner.queue.length, 1);
  assert.equal(runner.queue[0].action, 'childenv');

  const mf = (await request('GET', '/api/accounts/f')).account;
  assert.equal(mf.childrenProfileId, '1510ce36e8852206d95b1af35f207e10');
  assert.equal(mf.childrenProfileName, '鞠神母号子号-noi31082560@gmail.com');
  assert.equal(mf.childrenProfileCustom, true);

  // 容器面板渲染绑定窗口名与未入库会话提示
  const { containerMarkup, ContainerSelection } = await import('./fixtures/legacy-console/container-workbench.js');
  const html = containerMarkup(
    { ...mf, containerJar: ['a@example.test', 'extra.logged.in@gmail.com'] },
    new ContainerSelection(),
    [],
    (s) => String(s ?? '')
  );
  assert.match(html, /Roxy: 鞠神母号子号-noi31082560@gmail\.com/);
  assert.match(html, /extra\.logged\.in@gmail\.com/);

  // 解绑容器窗口记录
  runner.queue.length = 0; runner.jobs.clear();
  const c1 = await request('POST', '/api/accounts/f/bind-container', { clear: true });
  assert.equal(c1.status, 200);
  assert.equal(c1.cleared, true);
  const mfAfter = (await request('GET', '/api/accounts/f')).account;
  assert.equal(mfAfter.childrenProfileId, '');
  assert.equal(mfAfter.childrenProfileName, '');
  assert.equal(mfAfter.childrenProfileCustom, false);
});

test('subscription badges render clearly for all accounts and hideNoSub hides confirmed unsubscribed masters by default', async () => {
  const vm = await import('node:vm');
  const helpers = await import('./fixtures/legacy-console/container-workbench.js');
  const html = fs.readFileSync(new URL('./fixtures/legacy-console/index.html', import.meta.url), 'utf8');
  const src = fs.readFileSync(new URL('./fixtures/legacy-console/app.js', import.meta.url), 'utf8');
  const element = () => ({
    listeners: {}, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false, dataset: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, v) { v === undefined ? (this._s.has(c) ? this._s.delete(c) : this._s.add(c)) : (v ? this._s.add(c) : this._s.delete(c)); } },
    setAttribute() {}, addEventListener(n, fn) { (this.listeners[n] ||= []).push(fn); },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const nodes = new Map([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => ['#' + m[1], element()]));
  const document = { ...element(), querySelector: (s) => nodes.get(s) || null, querySelectorAll: () => [], createElement: element };
  const scope = { ...helpers, document, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }), setTimeout: () => 0, clearTimeout() {}, console, URLSearchParams, URL };
  vm.runInNewContext(src.replace(/^import [^;]+;\n/, '').replace(/\nboot\(\);\s*$/, '\nglobalThis.ui = { state, bind, rebuildModel, renderAll, buildRows };'), scope);
  const { state, bind, rebuildModel, renderAll, buildRows } = scope.ui;
  bind();
  assert.equal(state.hideNoSub, true, '默认启用隐藏无订阅母号');

  const ultraMaster = {
    id: 'mu', role: 'master', email: 'ultra@example.test', status: 'logged_in',
    inspect: { family: { state: 'manager', sharing: 'on' }, subscription: { state: 'active', items: [{ name: 'Google AI Ultra' }] } }
  };
  const noSubMaster = {
    id: 'mn', role: 'master', email: 'maruyama@example.test', status: 'logged_in',
    inspect: { family: { state: 'manager' }, subscription: { state: 'none', items: [] } }
  };
  const bannedMaster = {
    id: 'mb', role: 'master', email: 'mahammadrian@example.test', status: 'logged_in',
    agy: { state: 'banned', refreshToken: true },
    inspect: { family: { state: 'manager' }, subscription: { state: 'active', items: [{ name: 'Google AI Ultra' }] } }
  };
  const freshMaster = {
    id: 'mf', role: 'master', email: 'fresh@example.test', status: 'pending', inspect: null
  };
  const joinedKid = {
    id: 'ku', role: 'child', parentId: 'mu', email: 'kid@example.test', status: 'logged_in', inviteState: 'joined'
  };

  state.roleAware = true;
  state.serverTree = true;
  state.treeData = [
    { master: ultraMaster, children: [joinedKid] },
    { master: noSubMaster, children: [] },
    { master: bannedMaster, children: [] },
    { master: freshMaster, children: [] }
  ];
  state.accounts = [ultraMaster, noSubMaster, bannedMaster, freshMaster, joinedKid];
  rebuildModel();
  renderAll();

  // 默认过滤下：有订阅未封母号与新导入未检母号可见，无订阅(maruyama)与反重力封禁(mahammadrian)均默认隐藏
  assert.deepEqual(Array.from(buildRows(), (r) => r.acc.id), ['mu', 'mf']);
  assert.equal(nodes.get('#btn-hide-nosub').textContent, '✓ 隐藏无订阅/封禁母号 (2)');
  assert.match(nodes.get('#rows').innerHTML, /AI Ultra/);
  assert.match(nodes.get('#rows').innerHTML, /订阅未检/);

  // 钻入 ultraMaster 子页：子号明确显示「共享·AI Ultra」
  state.masterView = 'mu';
  renderAll();
  assert.match(nodes.get('#rows').innerHTML, /共享·AI Ultra/);

  // 退出子页并点击关闭隐藏开关：4 个母号全部可见
  state.masterView = null;
  nodes.get('#btn-hide-nosub').onclick();
  assert.equal(state.hideNoSub, false);
  assert.deepEqual(Array.from(buildRows(), (r) => r.acc.id), ['mu', 'mn', 'mb', 'mf']);
  assert.match(nodes.get('#rows').innerHTML, /无订阅/);
  assert.match(nodes.get('#rows').innerHTML, /反重力封/);
});

test('batch familyremove groups selected children by master, rejects empty selection, and UI deduplicates overlapping buttons', async () => {
  runner.queue.length = 0; runner.jobs.clear();

  // 1) POST /api/batch familyremove: 空 ids 或只传母号 → 拒绝（防误踢全部子号）
  assert.equal((await request('POST', '/api/batch', { action: 'familyremove', ids: [] })).status, 400);
  assert.equal((await request('POST', '/api/batch', { action: 'familyremove', ids: ['f'] })).status, 400);
  assert.equal(runner.queue.length, 0);

  // 2) POST /api/batch familyremove: 勾选同母号子号 a、b + 另一母号子号 c → 按母号聚合成 2 条任务，不撞 DUPLICATE_JOB
  const rBatch = await request('POST', '/api/batch', { action: 'familyremove', ids: ['a', 'b', 'c'] });
  assert.equal(rBatch.status, 200);
  assert.equal(rBatch.queued, 2);
  const jobF = rBatch.jobs.find((j) => j.accountId === 'f');
  const jobE = rBatch.jobs.find((j) => j.accountId === 'e');
  assert.deepEqual(jobF.params.members.map((m) => m.email), ['a@example.test', 'b@example.test']);
  assert.deepEqual(jobE.params.members.map((m) => m.email), ['c@example.test']);
  runner.queue.length = 0; runner.jobs.clear();

  // 3) POST /api/accounts/:id/familyremove: 单个子号自动重定向到所属母号；母号校验 childIds 归属；兼容未纳管 memberName/memberHref
  const rSingleChild = await request('POST', '/api/accounts/a/familyremove', { params: {} });
  assert.equal(rSingleChild.status, 200);
  assert.equal(rSingleChild.job.accountId, 'f');
  assert.deepEqual(rSingleChild.job.params.members.map((m) => m.childId), ['a']);
  runner.queue.length = 0; runner.jobs.clear();

  assert.equal((await request('POST', '/api/accounts/f/familyremove', { params: { childIds: ['c'] } })).status, 400);
  assert.equal((await request('POST', '/api/accounts/f/familyremove', { params: { childIds: [] } })).status, 400);

  const rLegacy = await request('POST', '/api/accounts/f/familyremove', {
    params: { memberName: 'Outsider', memberHref: 'https://myaccount.google.com/family/member/g/999' }
  });
  assert.equal(rLegacy.status, 200);
  assert.equal(rLegacy.job.params.memberName, 'Outsider');
  runner.queue.length = 0; runner.jobs.clear();

  // 4) UI 校验：顶栏子号上下文含「邀请并加入」与「踢出家庭」；母号信息卡与母号抽屉不再重复出现「邀请并加入」
  const html = fs.readFileSync(new URL('./fixtures/legacy-console/index.html', import.meta.url), 'utf8');
  assert.match(html, /data-batch="family"[^>]*data-ctx="child"[^>]*>邀请并加入<\/button>/);
  assert.match(html, /data-batch="familyremove"[^>]*data-ctx="child"[^>]*>踢出家庭<\/button>/);

  const vm = await import('node:vm');
  const helpers = await import('./fixtures/legacy-console/container-workbench.js');
  const src = fs.readFileSync(new URL('./fixtures/legacy-console/app.js', import.meta.url), 'utf8');
  const element = () => ({
    listeners: {}, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false, dataset: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, v) { v === undefined ? (this._s.has(c) ? this._s.delete(c) : this._s.add(c)) : (v ? this._s.add(c) : this._s.delete(c)); } },
    setAttribute() {}, addEventListener(n, fn) { (this.listeners[n] ||= []).push(fn); },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const nodes = new Map([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => ['#' + m[1], element()]));
  nodes.set('#drawer-container', element());
  const document = { ...element(), querySelector: (s) => nodes.get(s) || null, querySelectorAll: () => [], createElement: element };
  const fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    const data = await request(opts.method || 'GET', url, body);
    return { ok: data.status < 400, status: data.status, json: async () => data };
  };
  const scope = { ...helpers, document, fetch, setTimeout: () => 0, clearTimeout() {}, console, URLSearchParams, URL };
  vm.runInNewContext(
    src.replace(/^import [^;]+;\n/, '').replace(/\nboot\(\);\s*$/, '\nglobalThis.ui = { state, bind, rebuildModel, renderAll, openDrawer };'),
    scope
  );
  scope.ui.bind();
  scope.ui.state.serverTree = true;
  scope.ui.state.treeData = [{
    master: { id: 'f', role: 'master', email: 'f@example.test', status: 'logged_in', inspect: { subscription: { state: 'active', items: [{ name: 'AI Ultra' }] } } },
    children: [{ id: 'a', role: 'child', parentId: 'f', email: 'a@example.test', status: 'logged_in' }]
  }];
  scope.ui.state.accounts = [scope.ui.state.treeData[0].master, ...scope.ui.state.treeData[0].children];
  scope.ui.rebuildModel();
  scope.ui.state.masterView = 'f';
  scope.ui.renderAll();

  const mcHtml = nodes.get('#master-card').innerHTML;
  assert.doesNotMatch(mcHtml, /邀请并加入/, '母号信息卡不应重复顶栏的邀请并加入按钮');
  assert.doesNotMatch(mcHtml, /关支付/, '母号信息卡不应重复关支付按钮');
  assert.match(mcHtml, /母号登录/);
  assert.match(mcHtml, /母号详情/);

  await scope.ui.openDrawer('f');
  const drawerTopHtml = nodes.get('#drawer-body').innerHTML;
  const containerHtml = nodes.get('#drawer-container').innerHTML;
  assert.doesNotMatch(drawerTopHtml, /邀请并加入/, '母号抽屉操作区不再重复邀请并加入');
  assert.match(containerHtml, /邀请并加入/, '母号抽屉仅在子号容器勾选区保留邀请并加入');
  assert.match(containerHtml, /踢出家庭/, '母号抽屉子号容器勾选区提供踢出家庭');
  assert.match(containerHtml, /移除子号/, '母号抽屉子号容器勾选区提供移除子号');
});

test('POST /api/accounts/remove-children removes selected children, blocks master deletion, and prevents Roxy container auto-resurrection', async () => {
  runner.queue.length = 0; runner.jobs.clear();

  // 1) 空选与误传母号一律拦截
  assert.equal((await request('POST', '/api/accounts/remove-children', { ids: [] })).status, 400);
  assert.equal((await request('POST', '/api/accounts/remove-children', { ids: ['e'] })).status, 400);

  // 2) 移除母号 e 下的子号 c：从数据库删除，并写入母号 removedChildren 防回流名单
  const rRm = await request('POST', '/api/accounts/remove-children', { ids: ['c'] });
  assert.equal(rRm.status, 200);
  assert.equal(rRm.removed, 1);
  assert.equal((await request('GET', '/api/accounts/c')).status, 404);

  const me = (await request('GET', '/api/accounts/e')).account;
  assert.deepEqual(me.removedChildren, ['c@example.test']);
  assert.deepEqual(me.containerChildren, []);

  // 3) 容器面板即使 containerJar 里残留已移除子号的会话，也不再提示“未入库会话”
  const { containerMarkup, ContainerSelection } = await import('./fixtures/legacy-console/container-workbench.js');
  const html = containerMarkup(
    { ...me, containerJar: ['c@example.test'] },
    new ContainerSelection(),
    [],
    (s) => String(s ?? '')
  );
  assert.doesNotMatch(html, /未入库会话/);

  // 4) 顶栏已包含「移除子号」按钮
  const indexHtml = fs.readFileSync(new URL('./fixtures/legacy-console/index.html', import.meta.url), 'utf8');
  assert.match(indexHtml, /data-batch="removechild"[^>]*data-ctx="child"[^>]*>移除子号<\/button>/);
});

test('parseListAccountsPayload, pumpSkipButtons, and reconcileContainerSessions rescue valid sessions and flag revoked sessions', async () => {
  const { parseListAccountsPayload } = await import(pathToFileURL(path.join(tmp, 'src/google/session.js')));
  const { pumpSkipButtons } = await import(pathToFileURL(path.join(tmp, 'src/google/login.js')));
  const { patchAccount, importAccounts } = await import(pathToFileURL(path.join(tmp, 'src/store.js')));

  // 1) 解析真实 ListAccounts 载荷：区分 Cookie 有效账号（含高槽位 authuser=8）与掉登录/被撤账号（row[1]=0 或 row[9]=0）
  const rawPayload = `)]}'\n` + JSON.stringify([
    'gaia.l.a.r',
    [
      ['gaia.l.a', 1, 'Active Six', 'a@example.test', 'https://photo', 0, 0, 6, null, 1, '10006'],
      ['gaia.l.a', 0, 'Revoked B', 'b@example.test', 'https://photo', 0, 0, 7, null, 0, '10007'],
      ['gaia.l.a', 1, 'Expired Nine', 'exp@example.test', 'https://photo', 0, 0, 8, null, 0, '10008']
    ]
  ]);
  const parsed = parseListAccountsPayload(rawPayload);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.accounts.length, 3);
  assert.deepEqual(
    parsed.accounts.map((x) => ({ email: x.email, valid: x.valid, authuser: x.authuser })),
    [
      { email: 'a@example.test', valid: true, authuser: 6 },
      { email: 'b@example.test', valid: false, authuser: 7 },
      { email: 'exp@example.test', valid: false, authuser: 8 }
    ]
  );

  // 2) reconcileContainerSessions：
  //    - a 曾被过渡页误判成 dead(needs_verification)，但 ListAccounts 显示 valid=true → 自动救回 logged_in + screen.state='ok'
  //    - b 原为 logged_in，但 ListAccounts 显示 valid=false（掉登录） → 自动标为 logged_out
  //    - 手动标死的账号 manualDead 即使 valid=true 也不被覆盖
  await importAccounts('manualdead@example.test----pass', { role: 'child', parentEmail: 'f@example.test' });
  const mdAcc = (await request('GET', '/api/accounts?q=manualdead')).accounts[0];
  await patchAccount('a', {
    status: 'dead',
    screen: { state: 'dead', reason: 'needs_verification', detail: '卡在设置手机号页', checkedAt: 1 }
  });
  await patchAccount('b', {
    status: 'logged_in',
    screen: { state: 'ok', reason: '', detail: '', checkedAt: 1 }
  });
  await patchAccount(mdAcc.id, {
    status: 'dead',
    screen: { state: 'dead', reason: 'manual', detail: '人工标死', checkedAt: 1 }
  });

  const fakeSess = {
    kind: 'roxy',
    sessionKey: 'container:f',
    profileOwner: { id: 'f' },
    context: {
      pages: () => [{}],
      cookies: async () => [{ name: 'SID', domain: '.google.com' }, { name: 'HSID', domain: '.google.com' }],
      storageState: async () => ({ cookies: [], origins: [] })
    },
    page: { isClosed: () => false }
  };
  const protoWithManual = {
    ok: true,
    accounts: [
      ...parsed.accounts,
      { email: 'manualdead@example.test', name: 'MD', signedIn: true, valid: true, authuser: 9 }
    ]
  };
  const rec = await runner.reconcileContainerSessions('f', { session: fakeSess, protoResult: protoWithManual });
  assert.equal(rec.ok, true);
  assert.equal(rec.rescuedCount, 1);

  const accA = (await request('GET', '/api/accounts/a')).account;
  assert.equal(accA.status, 'logged_in', '实际已登录的子号应从误判死号自动救回为 logged_in');
  assert.equal(accA.screen?.state, 'ok');
  assert.match(accA.statusDetail, /authuser=6/);

  const accB = (await request('GET', '/api/accounts/b')).account;
  assert.equal(accB.status, 'logged_out', 'AT/Cookie 被撤销的子号应自动标为 logged_out');

  const accMD = (await request('GET', `/api/accounts/${mdAcc.id}`)).account;
  assert.equal(accMD.status, 'dead', '人工手动标死的账号保持死号不变');

  // 3) pumpSkipButtons：allowCancel=false 不点 Cancel；allowCancel=true 支持点击 Cancel / Skip / Not now
  let clickedLabels = [];
  const makeSkipPage = (btnText) => {
    let visible = true;
    return {
      evaluate: async (fn, phrases) => {
        if (!visible) return null;
        const set = new Set(phrases.map((p) => p.toLowerCase()));
        if (set.has(btnText.toLowerCase())) {
          visible = false;
          return { x: 20, y: 20, text: btnText.toLowerCase() };
        }
        return null;
      },
      mouse: {
        async move() {},
        async down() {},
        async up() { clickedLabels.push(btnText); }
      }
    };
  };
  assert.equal(await pumpSkipButtons(makeSkipPage('Cancel'), { rounds: 1, allowCancel: false }), 0);
  assert.equal(await pumpSkipButtons(makeSkipPage('Cancel'), { rounds: 1, allowCancel: true }), 1);
  assert.equal(await pumpSkipButtons(makeSkipPage('Skip'), { rounds: 1, allowCancel: false }), 1);
  assert.deepEqual(clickedLabels, ['Cancel', 'Skip']);
});

test('containerscan action reconciles active/expired/unmanaged accounts and exposes UI trigger button', async () => {
  const { liveSessions } = await import(pathToFileURL(path.join(tmp, 'src/browser.js')));
  const { patchAccount, getAccount } = await import(pathToFileURL(path.join(tmp, 'src/store.js')));
  const { containerMarkup, ContainerSelection } = await import('./fixtures/legacy-console/container-workbench.js');

  // 1) 前端抽屉「子号容器」区应渲染主动扫描入口按钮 data-act="containerscan"
  const html = containerMarkup(
    { id: 'f', email: 'f@example.test', childrenProfileId: 'dir_scan_01', containerChildren: [] },
    new ContainerSelection(),
    [],
    (s) => String(s)
  );
  assert.match(html, /data-act="containerscan"/);
  assert.match(html, /扫描登录态/);

  // 2) API POST /api/accounts/f/containerscan 正常入队
  const origPump = runner.pump;
  runner.pump = () => {};
  try {
    const queued = await request('POST', '/api/accounts/f/containerscan', { params: {} });
    assert.equal(queued.ok, true);
    assert.equal(queued.job.action, 'containerscan');
    assert.equal(queued.job.accountId, 'f');
    runner.queue.length = 0;
  } finally {
    runner.pump = origPump;
  }

  // 3) doContainerScan 复用活容器窗，走 ListAccounts 协议对账并区分在线 / 掉登 / 未入库在线
  await patchAccount('a', { status: 'logged_out' });
  await patchAccount('b', { status: 'logged_in' });
  const rawPayload =
    ")]}'\n" +
    JSON.stringify([
      'gaia.l.a.r',
      [
        ['gaia.l.a', 1, 'Child A', 'a@example.test', '', 1, 1, 0, null, 1, '101'],
        ['gaia.l.a', 1, 'Child B', 'b@example.test', '', 0, 0, 1, null, 0, '102'],
        ['gaia.l.a', 1, 'Extra', 'extra@example.test', '', 0, 0, 2, null, 1, '103']
      ]
    ]);
  const fakePage = {
    url: () => 'https://accounts.google.com/',
    isClosed: () => false,
    evaluate: async () => rawPayload
  };
  const fakeSess = {
    kind: 'roxy',
    sessionKey: 'container:f',
    profileOwner: { id: 'f' },
    page: fakePage,
    context: {
      pages: () => [fakePage],
      cookies: async () => [{ name: 'SID', domain: '.google.com' }, { name: 'HSID', domain: '.google.com' }],
      storageState: async () => ({ cookies: [], origins: [] })
    }
  };
  liveSessions.set('container:f', fakeSess);
  try {
    const res = await runner.doContainerScan(getAccount('f'));
    assert.equal(res.ok, true);
    assert.equal(res.validCount, 1);
    assert.equal(res.expiredCount, 1);
    assert.equal(res.rescuedCount, 1);
    assert.deepEqual(res.onlineEmails, ['a@example.test', 'extra@example.test']);
    assert.deepEqual(res.unmanagedEmails, ['extra@example.test']);
    assert.equal(getAccount('a').status, 'logged_in');
    assert.equal(getAccount('b').status, 'logged_out');
    assert.deepEqual(getAccount('f').containerJar, ['a@example.test', 'extra@example.test']);
    assert.equal(
      (await request('GET', '/api/accounts?q=extra@example.test')).accounts.length,
      0,
      '主动扫描只对账不自动建档未入库邮箱'
    );
  } finally {
    liveSessions.delete('container:f');
  }
});

test('shouldDisableExtensions keeps extensions enabled for children containers and shellunlock', async () => {
  const { shouldDisableExtensions } = await import(pathToFileURL(path.join(tmp, 'src/browser.js')));
  const master = { id: 'f', role: 'master' };
  const child = { id: 'a', role: 'child', parentId: 'f' };
  const standalone = { id: 's', role: 'standalone' };

  // 母号拉起子号容器（childenv / containerscan）：绝不禁用扩展
  assert.equal(shouldDisableExtensions(master, {}, true), false);
  // 子号走容器：绝不禁用扩展
  assert.equal(shouldDisableExtensions(child, { disableExtensions: false }, true), false);
  // shellunlock 显式强制启用扩展（即使对象是母号或独立号）
  assert.equal(shouldDisableExtensions(master, { forceEnableExtensions: true }, false), false);
  assert.equal(shouldDisableExtensions(standalone, { disableExtensions: true, forceEnableExtensions: true }, false), false);
  // 母号个人窗口仍保持禁扩展；独立号登录期间仍禁扩展
  assert.equal(shouldDisableExtensions(master, { disableExtensions: false }, false), true);
  assert.equal(shouldDisableExtensions(standalone, { disableExtensions: true }, false), true);
});
