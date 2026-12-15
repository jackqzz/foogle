import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const account = {id:'abc', role:'child', email:'abc@example.test', agy:{ shell:{state:'manual_qr'} }};
process.env.GUGUGAGA_DB = join(mkdtempSync(join(tmpdir(),'qr-lifecycle-')), 'db.json');
writeFileSync(process.env.GUGUGAGA_DB,JSON.stringify({version:2,seq:1,accounts:{abc:account},proxies:{},poolContainers:{}}));
const store = await import('../src/store.js');

function tab(parent) {
  const page = new EventEmitter();
  page.opener = async () => parent;
  page.url = () => 'https://offline.test/challenge/iap';
  page.isClosed = () => !!page.closed;
  page.close = async () => { page.closed = true; page.emit('close'); };
  return page;
}

test('an active tab cannot be reassigned to a second account', async () => {
  const {Runner}=await import('../src/runner.js');
  const runner=new Runner(), context=new EventEmitter(), page=tab();
  runner.claimChallenge(context,page,'a');
  assert.throws(()=>runner.claimChallenge(context,page,'b'),{code:'QR_TAB_CONFLICT'});
  assert.equal(runner.qrChallengeTabs.get(page),'a');
  runner.qrChallengeTabs.set(page,null);
  assert.throws(()=>runner.claimChallenge(context,page,'b'),{code:'QR_TAB_CONFLICT'});
});

test('concurrent jobs in one window cannot read or close each other’s tab', async () => {
  const {Runner}=await import('../src/runner.js');
  const {waitChallengeTab}=await import('../src/container-workbench.js');
  const runner=new Runner(), context=new EventEmitter();
  const a=tab(), b=tab(), pageA=tab(a), pageB=tab(tab(b));
  const unknown=tab();
  context.pages=()=>[unknown,pageA,pageB];
  const read=gate=>waitChallengeTab(context,{excludePages:new Set([a,b]),gate,timeoutMs:100});
  const [first,second]=await Promise.all([read(a),read(b)]);
  assert.ok(first===pageA && second===pageB,'only pages opened by this task are eligible');
  runner.claimChallenge(context,first,'a');
  runner.claimChallenge(context,second,'b');
  await runner.closeOwnedChallenge(second,'a');
  await runner.closeOwnedChallenge(first,'a');
  assert.ok(first.isClosed());
  assert.equal(second.isClosed(),false);
  assert.equal(unknown.isClosed(),false);
  assert.equal(runner.qrChallengeTabs.get(second),'b');
});

test('one refresh reservation, no duplicate adoption or late renewal of old code',async()=>{
  const s=await store.qrSessionOpen(account,{owner:'Alice'});
  assert.equal(typeof store.requestQrRefresh,'function');
  const request = (owner, id=s.id)=>store.requestQrRefresh('abc',{owner,sessionId:id,leaseMs:120000,limit:3});
  assert.equal((await request('Bob')).ok,false);
  const [a,b]=await Promise.all([request('Alice'), request('Alice')]);
  assert.ok(a.ok && b.ok && b.duplicate);
  assert.equal(a.startedAt,b.startedAt);
  await store.qrSessionEnsure(account);
  assert.equal(store.qrSessionList().length,1);
  assert.equal(store.qrSessionActive('abc').id,s.id);
  await store.qrSessionOpen(account,{owner:'Alice',refreshIdx:1});
  assert.equal(store.qrSessionList()[1].status,'replaced');
  assert.equal((await request('Alice')).ok,false);
});

test('system faults do not give scan credit or create an extra code',async()=>{
  const active=store.qrSessionActive('abc');
  const count=store.qrSessionList().length;
  await store.qrSessionResolve('abc',{sessionId:active.id,result:'system_error',detail:'换码超时'});
  assert.equal(store.qrSessionList()[0].status,'system_error');
  assert.equal(store.qrStatsSnapshot().counts.Alice,undefined);
  assert.equal(store.qrSessionList().length,count);
});

test('one retry at 60s, hard stop at 120s, late result cannot be published',async t=>{
  const {QrDelivery}=await import('../src/qr-delivery.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  let retries=0, late;
  const wait=new QrDelivery(1000,()=>retries++);
  const result=wait.guard(new Promise(r=>{late=r;}));
  t.mock.timers.tick(59999);
  assert.equal(retries,0);
  t.mock.timers.tick(1);
  assert.equal(retries,1);
  t.mock.timers.tick(60000);
  await assert.rejects(result,{code:'QR_TIMEOUT'});
  late('old');
  assert.throws(()=>wait.check(),{code:'QR_TIMEOUT'});
  assert.equal(retries,1);
});

test('stopping or completing cancels timers, retry re-reads the same output once',async t=>{
  const {QrDelivery}=await import('../src/qr-delivery.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:5000});
  let reads=0;
  const wait=new QrDelivery();
  const result=wait.receive(()=>++reads===2?'ready':null);
  await Promise.resolve();
  t.mock.timers.tick(60000);
  assert.equal(await result,'ready');
  wait.finish();
  const stop=new QrDelivery();
  const pending=stop.guard(new Promise(()=>{}));
  stop.cancel();
  await assert.rejects(pending,{code:'QR_CANCELLED'});
  t.mock.timers.tick(300000);
  assert.equal(reads,2);
  assert.doesNotThrow(()=>wait.check());
});

test('a stalled first image read cannot replace the retry image',async t=>{
  const {QrDelivery}=await import('../src/qr-delivery.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const delivery=new QrDelivery();
  let reads=0,late;
  const image=delivery.receive(()=>++reads===1?new Promise(resolve=>{late=resolve;}):'second');
  t.mock.timers.tick(60000);
  assert.equal(await image,'second');
  delivery.finish();
  late('first');
  assert.equal(await image,'second');
  assert.equal(reads,2);
});

test('initial delivery deadline releases the runner even when setup is blocked',async t=>{
  const {Runner}=await import('../src/runner.js');
  const runner=new Runner();
  runner.ensureSession=()=>new Promise(()=>{});
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const result=runner.doShellUnlock(account);
  t.mock.timers.tick(60000);
  assert.equal(runner.qrDeliveryInfo(account.id).retrying,true);
  t.mock.timers.tick(60000);
  assert.equal((await result).state,'qr_error');
  assert.equal(runner.qrDeliveryInfo(account.id),null);
  assert.equal(store.getAccount(account.id).agy.shell.state,'qr_error');
});
