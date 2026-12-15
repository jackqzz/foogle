import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SESSION_COOKIE } from '../src/auth.js';

const a={id:'Channel000000001',role:'channel'}, b={id:'Channel000000002',role:'channel'};
const users={[a.id]:a,[b.id]:b};
const accounts={};
for(const id of ['idle','live','bound','late','success','failed','timeout','old','master','review','change']) {
  accounts[id]={id,role:id==='master'?'master':'child',agy:{refreshToken:true,shell:{state:id==='idle'?'':'manual_qr'}}};
}
accounts.bound.channelId=a.id;
process.env.GUGUGAGA_DB=join(mkdtempSync(join(tmpdir(),'qr-claim-')),'db.json');
writeFileSync(process.env.GUGUGAGA_DB,JSON.stringify({version:2,accounts,users,proxies:{},poolContainers:{}}));
const store=await import('../src/store.js');
const get=store.getAccount;
const visible=(id,user)=>store.channelUserCanSeeAccount(get(id),user);
const claim=(id,user=a,options={})=>store.qrSessionClaim(id,user.id,{...options,actor:user});

test('preclaim is exclusive and creates no QR history, release cancels late heartbeats',async()=>{
  const [one,two]=await Promise.all([claim('idle'),claim('idle',b)]);
  assert.equal(one.ok,true);
  assert.equal(two.ok,false);
  assert.ok(one.claimId);
  assert.equal(store.qrSessionActive('idle'),null);
  assert.equal(visible('idle',b),false);
  assert.ok(!get('idle').channelUserId);
  assert.equal((await store.qrSessionRelease('idle',b.id)).ok,false);
  assert.ok((await store.qrSessionRelease('idle',a.id,one.claimId)).ok);
  assert.ok(visible('idle',b));
  assert.equal((await claim('idle',a,{renew:true,claimId:one.claimId})).ok,false);
  assert.ok((await claim('idle',b)).ok);
  assert.equal(visible('idle',a),false);
  assert.equal((await claim('master')).ok,false);
});

test('a live claim hides the account, including the history and direct channel view',async()=>{
  const s=await store.qrSessionOpen(get('live'));
  const r=await claim('live');
  assert.ok(visible('live',a));
  assert.equal(visible('live',b),false);
  assert.equal(store.channelUserSessionVisible({owner:b.id},get('live'),b),false);
  assert.equal(store.qrSessionActive('live').id,s.id);
  assert.ok((await store.qrSessionRelease('live',a.id,r.claimId)).ok);
  assert.ok(visible('live',b));
  assert.equal(store.qrSessionActive('live').owner,'');
  assert.ok(!get('live').agy.shell.scanOwner);
});

test('administrator assignments survive release and cannot be taken',async()=>{
  assert.equal((await claim('bound',b)).ok,false);
  assert.ok((await claim('bound')).ok);
  assert.ok((await store.qrSessionRelease('bound',a.id)).ok);
  assert.equal(get('bound').channelId,a.id);
  assert.equal(visible('bound',b),false);
});

test('expiry returns the account and invalidates both stale release and renewal',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const r=await claim('timeout');
  t.mock.timers.tick(120000);
  assert.ok(visible('timeout',b));
  assert.equal((await claim('timeout',a,{renew:true,claimId:r.claimId})).ok,false);
  const next=await claim('timeout');
  assert.notEqual(next.claimId,r.claimId);
  assert.equal((await store.qrSessionRelease('timeout',a.id,r.claimId)).ok,false);
  assert.equal(visible('timeout',b),false);
});

test('only final confirmation for this claim binds once, replacement preserves the lease',async()=>{
  const old=await store.qrSessionOpen(get('success'));
  await claim('success');
  const s=await store.qrSessionOpen(get('success'),{refreshIdx:1});
  assert.equal(s.owner,a.id);
  await store.qrSessionVerifying('success');
  assert.ok(!get('success').channelUserId);
  assert.equal(await store.qrSessionResolve('success',{sessionId:old.id,result:'confirmed'}),null);
  const finish=()=>store.qrSessionResolve('success',{sessionId:s.id,result:'confirmed'});
  await finish();
  assert.equal(get('success').channelUserId,a.id);
  assert.equal(get('success').channelId,a.id);
  assert.equal(await finish(),null);
  assert.equal(store.qrStatsSnapshot().counts[a.id],1);
  assert.equal(visible('success',b),false);
});

test('an old page cannot refresh after release and reclaim of the same code by the same user',async()=>{
  const s=await store.qrSessionOpen(get('change'));
  const first=await claim('change');
  await store.qrSessionRelease('change',a.id,first.claimId);
  const current=await claim('change');
  const refresh=claimId=>store.requestQrRefresh('change',{owner:a.id,sessionId:s.id,claimId,leaseMs:120000,limit:3});
  assert.equal((await refresh(first.claimId)).ok,false);
  assert.ok((await refresh(current.claimId)).ok);
});

test('an expired review cannot permanently assign an account',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const s=await store.qrSessionOpen(get('review'));
  await claim('review');
  await store.qrSessionVerifying('review');
  t.mock.timers.tick(120001);
  await store.qrSessionResolve('review',{sessionId:s.id,result:'confirmed'});
  assert.ok(!get('review').channelUserId);
  assert.ok(visible('review',b));
});

test('failure and release leave no permanent owner, late results cannot bind',async()=>{
  for(const id of ['late','failed']) {
    const s=await store.qrSessionOpen(get(id));
    const r=await claim(id);
    if(id==='late') await store.qrSessionRelease(id,a.id,r.claimId);
    await store.qrSessionVerifying(id);
    await store.qrSessionResolve(id,{sessionId:s.id,result:id==='late'?'confirmed':'failed'});
    assert.ok(!get(id).channelUserId);
    assert.ok(visible(id,b));
  }
});

test('two isolated channel views enforce ownership over HTTP, including abandoned reviews',async t=>{
  const ac={id:'aa99',email:'sample@example.test',role:'child',agy:{refreshToken:true,
    shell:{state:'manual_confirmed',checkedAt:Date.now()-600000,qrSessionId:'orphan'}}};
  const sid=await store.createSession(a.id), other=await store.createSession(b.id);
  const db=join(mkdtempSync(join(tmpdir(),'qr-http-')),'db.json');
  const {sessions}=JSON.parse(readFileSync(process.env.GUGUGAGA_DB,'utf8'));
  writeFileSync(db,JSON.stringify({version:2,users,sessions,accounts:{aa99:ac},proxies:{},poolContainers:{},
    qrSessions:[{id:'orphan',accountId:ac.id,status:'verifying',createdAt:Date.now()-600000}]}));
  const child=spawn(process.execPath,['src/server.js'],{env:{...process.env,HOST:'127.0.0.1',PORT:'0',GUGUGAGA_DB:db},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const closed=once(child,'exit');child.kill('SIGTERM');await closed;}});
  let origin='';
  for await (const chunk of child.stdout.iterator({destroyOnReturn:false})) {
    origin=chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if(origin) break;
  }
  child.stdout.resume();
  assert.ok(origin);
  const req=async (token,action,body)=>{
    const r=await fetch(origin+(action?`/api/accounts/aa99/${action}`:'/api/qr-queue'),{
      method:body?'POST':'GET',headers:{cookie:`${SESSION_COOKIE}=${token}`,'content-type':'application/json'},
      body:body?JSON.stringify(body):undefined});
    return {status:r.status,...await r.json()};
  };
  assert.equal((await req(other)).candidates.length,1);
  const r=await req(sid,'qr-claim',{intent:'claim'});
  assert.equal(r.status,200,r.error);
  assert.ok(r.claimId);
  assert.equal((await req(other)).candidates.length,0);
  assert.equal((await req(other,'qr-status')).status,403);
  assert.equal((await req(other,'qr-claim',{intent:'claim'})).status,403);
  assert.ok(!(await req(sid)).candidates[0].channelUserId);
  assert.equal((await req(sid,'qr-release',{claimId:r.claimId})).status,200);
  assert.equal((await req(sid,'qr-claim',{intent:'renew',claimId:r.claimId})).status,409);
  assert.equal((await req(other)).candidates.length,1);
});
