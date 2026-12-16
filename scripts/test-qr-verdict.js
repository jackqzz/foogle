// Offline only. Exercise the actual accounting code with synthetic page events.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'foogle-qr-verdict-'));
process.env.GUGUGAGA_DB = join(dir, 'db.json');
const legacy = {id:'old', accountId:'old', status:'confirmed', verdict:'confirmed', owner:'Alice',
  via:'scan_closed', detail:'扫码信号(验证页关闭)：验证页完成跳转（解锁流程走完）'};
writeFileSync(process.env.GUGUGAGA_DB, JSON.stringify({version:2, seq:1, accounts:{}, proxies:{}, poolContainers:{},
  qrSessions:[legacy, {...legacy, id:'checked', accountId:'checked', detail:'复核通过（Verify 门未再现）'},
    {id:'navOnly',accountId:'navOnly',status:'failed',via:'scan_nav',detail:'仅检测到页面跳转，未确认扫码成功'},
    ...Array.from({length:475},(_,i)=>({id:`archive-${i}`, status:'expired'}))], qrStats:{counts:{Alice:2}}}));
const store = await import('../src/store.js');
const { Runner } = await import('../src/runner.js');
const source = readFileSync(new URL('../src/runner.js', import.meta.url), 'utf8');
const from = source.indexOf('const closeChallenge = async');
const to = source.indexOf('await delivery.guard(chPage.bringToFront()', from);
assert.ok(from > 0 && to > from);

test('manual GCP and QR jobs never use the global sender, including refresh and review', () => {
  for (const method of [Runner.prototype.doGcpUnlock, Runner.prototype.doShellUnlock]) {
    const dependency = method.toString().match(/smsSend|LaoshiSms|smsSubmit|smsTick|API代发|api_verified/);
    assert.equal(dependency?.[0], undefined, `${method.name} must be independent of SMS forwarding`);
  }
});

async function simulate(id, origin, content, closeAt = Infinity) {
  const account = {id, email:id+'@example.test', agy:{shell:{state:'manual_qr'}}};
  await store.qrSessionOpen(account, {owner:id});
  let now = 0, closed = false;
  const records = [], submitted = [], states = [];
  const curCh = {isClosed:()=>closed || now >= closeAt, url:()=> 'about:blank', close:async()=>{closed=true;}};
  const ctx = {
    account, curCh, gatePage:{isClosed:()=>false}, refreshCount:0, QR_REFRESH_LIMIT:3,
    solver:null, // 自动代发解算器：手动路径恒 null，此处不注入
    fs:{unlink(){}}, qrPath:'unused', logger:{step(){}}, keepAlive:true,
    getAccount:()=>account, addHistory:async (_,entry)=>records.push(entry),
    qrSessionVerifying:store.qrSessionVerifying, qrSessionResolve:store.qrSessionResolve,
    Date:{now:()=>now}, sleep:async ms=>{now+=ms;assert.ok(now<150000);},
    pageText:async()=>typeof content==='function'?content(now):content, origin,
    qrChallengeTabs:new Map([[curCh,id]]), closeOwnedChallenge:Runner.prototype.closeOwnedChallenge,
    markShellState:async (_,state,detail,source,extra)=>{states.push(state);account.agy.shell={state,detail,source,...extra};},
    submit:job=>submitted.push(job)
  };
  await runInNewContext(`(async () => {${source.slice(from,to)}; return confirmScanned(origin || await waitForManual());})()`,ctx);
  const session = store.qrSessionList(1)[0];
  assert.notEqual(session.status, 'confirmed');
  assert.equal(records.some(r => r.ok), false);
  assert.equal(store.qrStatsSnapshot().counts[id] || 0, 0);
  return {session, submitted, account, states, closed, records, now};
}

const zh = '正在解锁访问权限\n这可能需要几秒钟的时间\noffline@example.test';
for (const origin of ['scan_nav','manual_checking','']) {
  test(`localized progress stays visible and cannot be mistaken for failure (${origin||'unchanged URL'})`,async()=>{
    const r=await simulate('localized-'+origin,origin,t=>t<3000?zh:'正在解鎖\n存取權限',20000);
    assert.ok(r.states.includes('unlocking'));
    assert.equal(r.closed,false);
    assert.equal(r.submitted.length,0);
    assert.equal(r.session.status,'unverified');
    assert.equal(r.account.agy.shell.state,'qr_unverified');
    assert.match(r.session.detail,/解锁中/);
  });
}
test('a visible progress page is not closed or marked failed when observation expires',async()=>{
  const r=await simulate('timeout','scan_nav',zh);
  assert.ok(r.now>=120000);
  assert.equal(r.session.status,'unverified');
  assert.equal(r.closed,false);
  assert.equal(r.submitted.length,0);
});

for (const [origin, when] of [['scan_closed',0],['manual_checking',1200],['scan_unlocking',2400],['scan_nav',1200]]) {
  test(`no credit on close during ${origin}`, async () => {
    const {session, submitted, account} = await simulate(origin,origin,'',when);
    const progressed = origin === 'scan_unlocking';
    assert.equal(session.status,progressed?'unverified':'aborted');
    assert.equal(Boolean(session.progressAt),progressed);
    assert.equal(session.via,'scan_closed');
    assert.equal(account.agy.shell.state,progressed?'qr_unverified':'qr_failed');
    assert.equal(submitted.length,0);
  });
}
test('navigation without evidence and empty page reads do not confirm', async()=>{
  for (const [id, origin, text] of [['nav','scan_nav','Unrelated page'],['blank','scan_unlocking','']]) {
    const {submitted, session} = await simulate(id,origin,text);
    assert.equal(submitted.length,0);
    assert.equal(session.status,'unverified');
  }
});
test('old close-only verdicts are discounted without changing the source records',()=>{
  const entries = store.qrSessionList(Infinity);
  assert.equal(entries.find(s => s.id==='old').status,'unverified');
  assert.equal(entries.find(s => s.id==='navOnly').status,'unverified');
  assert.equal(entries.find(s => s.id==='checked').status,'confirmed');
  assert.equal(store.qrStatsSnapshot().counts.Alice,1);
  assert.deepEqual(JSON.parse(readFileSync(process.env.GUGUGAGA_DB)).qrSessions[0],legacy);
});
test('no success credit from a close event, even if a caller requests it', async()=>{
  await store.qrSessionOpen({id:'guard'}, {owner:'guard'});
  await store.qrSessionVerifying('guard','scan_closed');
  await store.qrSessionResolve('guard',{result:'confirmed'});
  assert.notEqual(store.qrSessionList(1)[0].status,'confirmed');
  assert.ok(!store.qrStatsSnapshot().counts.guard);
});
test('new sessions do not describe a historical close as a pass', async()=>{
  const next = await store.qrSessionOpen({id:'old'});
  assert.equal(next.detail,'');
});
test('an unreviewed or unidentified session cannot be credited', async()=>{
  const session = await store.qrSessionOpen({id:'unreviewed'}, {owner:'unreviewed'});
  await store.qrSessionResolve(session.accountId,{sessionId:session.id, result:'confirmed'});
  assert.equal(store.qrSessionActive(session.accountId)?.status,'claimed');
  await store.qrSessionVerifying(session.accountId,'manual_checking');
  await store.qrSessionResolve(session.accountId,{result:'confirmed'});
  assert.equal(store.qrSessionActive(session.accountId)?.status,'verifying');
  assert.ok(!store.qrStatsSnapshot().counts.unreviewed);
});
test('a delayed result cannot credit a replacement code', async()=>{
  const a={id:'renewed'};
  const old=await store.qrSessionOpen(a, {owner:'A'});
  const fresh=await store.qrSessionOpen(a, {owner:'B'});
  await store.qrSessionResolve(a.id,{sessionId:old.id, result:'confirmed'});
  assert.equal(store.qrSessionActive(a.id)?.id,fresh.id);
  assert.ok(!store.qrStatsSnapshot().counts.B);
});
test('disappearing progress text is not a completed scan', async()=>{
  const {session} = await simulate('transition','scan_unlocking','Another page');
  assert.equal(session.status,'verifying');
});
test('progress is attributed to the same session across language changes',async()=>{
  const r=await simulate('mixed','scan_nav',t=>t<11000?zh:t<17500?'Unlocking access':'Other page');
  assert.ok(r.now>=17500);
  assert.equal(r.session.status,'verifying');
  assert.ok(r.session.progressAt);
  assert.ok(r.session.reviewAt >= r.session.progressAt);
  assert.equal(r.session.id,r.account.agy.shell.qrSessionId);
});
for (const [scenario, passAt, expected] of [
  ['immediate',1,'confirmed'], ['late',4,'confirmed'], ['negative',0,'failed'],
  ['exception',-1,'unverified'], ['timeout',0,'unverified'], ['replaced',4,'expired']
]) {
  test(`settle once after the complete review (${scenario})`, async()=>{
    const id = `review-${scenario}`;
    const {session, account} = await simulate(id,'scan_nav',t=>t<15000?zh:'Another page');
    account.agy.refreshToken = true;
    const start = source.indexOf('async doGcpUnlock(');
    const end = source.indexOf('async doCloudCheck(account)', start);
    assert.ok(start > 0 && end > start);
    let calls=0;
    const runner = runInNewContext(`new (class {${source.slice(start,end)}})()`,{
      getAccount:()=>account, sleep:async()=>{}, addHistory:async()=>{}, qrSessionResolve:store.qrSessionResolve,
      patchAccount:async(id,p)=>{Object.assign(account.agy,p.agy||{});}
    });
    runner.markShellState=async(_,state)=>{account.agy.shell={state};};
    runner.doAgProbe=async()=>{
      if(passAt===-1) throw new Error('offline');
      return {ok:++calls===passAt, detail:scenario==='timeout'?'network timeout':'validation_required'};
    };
    runner.doShellUnlock=async()=>{
      assert.equal(store.qrSessionActive(id)?.id,session.id);
      if(scenario==='replaced') await store.qrSessionOpen(account,{owner:id});
      return {ok:true,state:'clean'};
    };
    if(passAt===-1) await assert.rejects(runner.doGcpUnlock(account),/offline/);
    else assert.equal((await runner.doGcpUnlock(account)).ok,passAt>0);
    assert.equal(store.qrSessionList(Infinity).find(s=>s.id===session.id).status,expected);
    if(expected==='unverified') assert.equal(account.agy.shell.state,'qr_unverified');
    await store.qrSessionResolve(id,{sessionId:session.id,result:'confirmed'});
    assert.equal(store.qrStatsSnapshot().counts[id] || 0, Number(expected==='confirmed'));
    if(scenario==='replaced') assert.equal(store.qrSessionActive(id).status,'claimed');
  });
}
test('ambiguous credits stay excluded after history rolls over',async()=>{
  const size = store.qrSessionList(Infinity).length;
  for(let i=size;i<=500;i++) await store.qrSessionOpen({id:'overflow'});
  assert.equal(store.qrSessionList(Infinity).some(s=>s.id==='old'),false);
  assert.equal(store.qrStatsSnapshot().counts.Alice,1);
});
