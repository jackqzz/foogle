import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'foogle-identity-'));
process.env.GUGUGAGA_DB = path.join(tmp, 'db.json');
const { config } = await import('../src/config.js');
config.statesDir = tmp; config.artifactsDir = tmp;
const { Runner } = await import('../src/runner.js');
const { getAccount } = await import('../src/store.js');
const reader = async (...args) => (await import('../src/google/container-identity.js')).verifyContainerAccount(...args);
const email = 'second+child@example.test';
const url = 'https://myaccount.google.com/u/2/';
beforeEach(() => fs.writeFileSync(process.env.GUGUGAGA_DB, JSON.stringify({version:2,proxies:{},accounts:{
  f:{id:'f',role:'master',email:'parent@example.test'}, a:{id:'a',role:'child',parentId:'f',email,status:'error',password:'fixture-only',lastLoginAt:100,screen:{state:'unknown'},stats:{loginOk:1,loginFail:2}}
}})));
after(() => fs.rmSync(tmp, {recursive:true,force:true}));

// DOM fixtures, no network. Run the actual browser predicate, not a stubbed identity verdict.
function fixture({ landing=url, labels=[`Google Account: Child (${email})`], header=true, visible=true, href='https://accounts.google.com/SignOutOptions', navError=false, cannotOpen=false }={}) {
  const shared={url:()=> 'https://accounts.google.com/signin/challenge/pwd',goto:()=>assert.fail('must not navigate shared tab')};
  const pages=[], visits=[];
  const elements=labels.map(label=>({href,getAttribute:k=>k==='aria-label'?label:k==='href'?href:null,closest:()=>header?{}:null,getClientRects:()=>visible?[{}]:[],getBoundingClientRect:()=>({width:visible?10:0,height:10})}));
  const context={pages:()=>[shared,...pages.filter(p=>!p.closed)],cookies:async()=>[{name:'SID',domain:'.google.com'},{name:'HSID',domain:'.google.com'}],storageState:async()=>({cookies:[],origins:[]}),
    async newPage(){ if(cannotOpen) throw Error('cannot open'); let at='about:blank';
      const page={closed:false, url:()=>at, close:async()=>{ page.closed=true; }, goto:async u=>{visits.push(u); if(navError) throw Error('timeout'); at=landing;},
        async waitForFunction(fn,arg){const dom={location:new URL(at),URL,document:{querySelectorAll:()=>elements,body:{innerText:`Contact ${email}`}},getComputedStyle:()=>({display:'block',visibility:'visible'})};
          const result=vm.runInNewContext('('+fn.toString()+')',dom)(arg); if(!result) throw Error('identity unavailable');
          return {jsonValue:async()=>JSON.parse(JSON.stringify(result)),dispose:async()=>{}};}
      }; pages.push(page); return page;
    }};
  return {shared,pages,visits,context,session:{kind:'ads',sessionKey:'container:f',profileOwner:{id:'f'},page:shared,context}};
}

test('exact authenticated active account on slot 2, even when a roster stopped at slot 1', async()=>{
  const f=fixture(); const r=await reader(f.context,email.toUpperCase());
  assert.equal(r.ok,true); assert.equal(r.authuser,2); assert.equal(r.state,'logged_in');
  assert.equal(f.visits.length,1); const u=new URL(f.visits[0]); assert.equal(u.origin,'https://myaccount.google.com'); assert.equal(u.searchParams.get('authuser'),email); assert.ok(f.pages.every(p=>p.closed));
});
for(const [name,spec] of Object.entries({ 'different active account; target only in body or query':{labels:['Google Account: Other (other@example.test)']},
  'ambiguous current account markers':{labels:[`Account (${email})`,'Account (other@example.test)']}, 'target is only a substring':{labels:[`Account (old.${email})`]},
  'challenge even if target is shown':{landing:'https://accounts.google.com/signin/challenge/pwd?continue=https://myaccount.google.com/'}, 'marketing page':{landing:'https://www.google.com/account/about/'},
  'lookalike origin':{landing:'https://myaccount.google.com.example.test/u/2/'},'body and shared cookies only':{labels:[]}, 'hidden account control':{visible:false}, 'non-header email link':{header:false}, 'lookalike signout link':{href:'https://example.test/SignOutOptions'}, 'probe navigation fails':{navError:true},'new page unavailable':{cannotOpen:true}})) {
  test(name, async()=>{const f=fixture(spec); const r=await reader(f.context,email); assert.equal(r.ok,false); assert.equal(r.state,'session_unconfirmed'); assert.ok(f.pages.every(p=>p.closed));});
}
test('verify corrects the row with fresh proof; does not forge a new login time or count', async()=>{
  const f=fixture(), r=new Runner(); r.ensureSession=async()=>({session:f.session,opened:false});
  assert.equal((await r.doVerify(getAccount('a'))).ok,true);
  const a=getAccount('a'); assert.equal(a.status,'logged_in'); assert.equal(a.lastLoginAt,100); assert.equal(a.stats.loginOk,1); assert.equal(a.stats.loginFail,2); assert.ok(a.lastCheckAt>100); assert.ok(f.pages.every(p=>p.closed));
});
test('inconclusive verification ends as review, not as logout, failed credentials or a dead account', async()=>{
  const f=fixture({labels:[]}),r=new Runner(); r.ensureSession=async()=>({session:f.session,opened:false});
  const j=await r.execute({id:'j',accountId:'a',action:'verify',params:{}}); assert.equal(j.state,'review'); assert.equal(j.result.ok,false); assert.equal(getAccount('a').status,'session_unconfirmed'); assert.equal(getAccount('a').stats.loginFail,2); assert.equal(getAccount('a').screen.state,'unknown');
});
test('a row login recognizes an existing session without touching the shared tab or repeating login', async()=>{
  const f=fixture(),r=new Runner(); r.ensureSession=async()=>({session:f.session,opened:true});
  const j=await r.execute({id:'j',accountId:'a',action:'login',params:{}}); assert.equal(j.state,'done'); assert.equal(j.result.reused,true); assert.equal(getAccount('a').lastLoginAt,100); assert.equal(getAccount('a').stats.loginOk,1); assert.equal(f.visits.length,1);
});
test('a challenge in the read-only check is not automatically retried; no credential failure or screen change', async()=>{
  const f=fixture({landing:'https://accounts.google.com/signin/challenge/pwd'}),r=new Runner(); r.ensureSession=async()=>({session:f.session,opened:true});
  const j=await r.execute({id:'j',accountId:'a',action:'login',params:{}}); assert.equal(j.state,'review'); assert.equal(getAccount('a').stats.loginFail,2); assert.equal(getAccount('a').screen.state,'unknown'); assert.equal(f.visits.length,1);
});

// Exercise the POST-login path as well as preflight: start from a completed
// landing, with synthetic proof only, never drive a password/MFA form.
test('actual login finalizer checks the requested account without navigating the completed login tab to slot zero', async()=>{
  const { finalizeSuccess }=await import('../src/google/login.js');
  const f=fixture(); const result=await finalizeSuccess(f.shared,f.context,{email},{ok:true,state:'logged_in',detail:'fixture login'},{container:true,rowContainerLogin:true,containerName:'fixture.children'});
  assert.equal(result.ok,true); assert.equal(result.authuser,2); assert.equal(result.email,email); assert.equal(f.visits.length,1); assert.ok(f.pages.every(p=>p.closed));
});
test('finalizer will not save another account’s session even when session cookies exist', async()=>{
  const { finalizeSuccess }=await import('../src/google/login.js');
  const f=fixture({labels:['Other (other@example.test)']}); let saved=false; f.context.storageState=async()=>{saved=true;};
  const result=await finalizeSuccess(f.shared,f.context,{email},{ok:true,state:'logged_in'},{container:true,rowContainerLogin:true}); assert.equal(result.state,'session_unconfirmed'); assert.equal(saved,false);
});

test('the credentials guard rejects a stale account, unknown identity, unrelated origin and generic phone fields', async()=>{
  const { matchesContainerCredentialPage }=await import('../src/google/login.js');
  for(const [step,path,subject,totp,ok] of [
    ['pwd','https://accounts.google.com/v3/signin/challenge/pwd','other@example.test',false,false],
    ['pwd','https://accounts.google.com/v3/signin/challenge/pwd',null,false,false],
    ['pwd','https://example.test/v3/signin/challenge/pwd',email,false,false],
    ['pwd','https://accounts.google.com/v3/signin/challenge/pwd',email,false,true],
    ['totp','https://accounts.google.com/v3/signin/challenge/ipp',email,false,false],
    ['totp','https://accounts.google.com/v3/signin/challenge/totp',email,false,false],
    ['totp','https://accounts.google.com/v3/signin/challenge/totp',email,true,true]
  ]) {
    const el={textContent:subject,getClientRects:()=>[{}],getAttribute:()=>null};
    const dom={location:new URL(path),getComputedStyle:()=>({visibility:'visible'}),document:{querySelectorAll:q=>q.startsWith('input') ? (totp?[el]:[]) : (subject?[el]:[])}};
    const p={evaluate:async(fn,arg)=>vm.runInNewContext('('+fn.toString()+')',dom)(arg)};
    assert.equal(await matchesContainerCredentialPage(p,email,step),ok);
  }
});
test('wrong or external container: no page read or account update', async()=>{
  for(const action of ['verify','login']) {
    for(const overrides of [{kind:'attach'},{profileOwner:{id:'another'}},{sessionKey:'personal'}]) {
      const r=new Runner(),f=fixture(); r.ensureSession=async()=>({session:{...f.session,...overrides},opened:false});
      const j=await r.execute({id:'j',accountId:'a',action,params:{}}); assert.equal(j.state,'review'); assert.equal(f.pages.length,0); assert.equal(getAccount('a').status,'error');
    }
  }
});

test('a verified signed-in row is not a new credential screen; previous screen and counts survive', async()=>{
  const f=fixture(),r=new Runner();r.ensureSession=async()=>({session:f.session,opened:false});
  const before=getAccount('a');assert.equal((await r.doLogin(before)).reused,true);
  const after=getAccount('a');assert.deepEqual(after.screen,before.screen);assert.deepEqual(after.stats,before.stats);
});
test('release or reparent while proof tab is open: no writes to the newly owned row and no new login', async()=>{
  const {patchAccount}=await import('../src/store.js'); const f=fixture(),r=new Runner(); const open=f.context.newPage.bind(f.context);
  f.context.newPage=async()=>{const p=await open(),go=p.goto.bind(p); p.goto=async url=>{await patchAccount('a',{parentId:'other'});return go(url);};return p;};r.ensureSession=async()=>({session:f.session,opened:false});
  const j=await r.execute({id:'j',accountId:'a',action:'login',params:{}});assert.equal(j.state,'review');assert.equal(j.result.reason,'wrong_container');assert.equal(getAccount('a').status,'error');assert.equal(f.visits.length,1);
});

test('known official signed-out landing is distinct from an arbitrary redirect or a challenge', async()=>{
  for (const [landing, reason] of [
    ['https://www.google.com/account/about/?hl=en','signed_out'],
    ['https://accounts.google.com/v3/signin/identifier','signed_out'],
    ['https://accounts.google.com/v3/signin/challenge/totp','verification'],
    ['https://example.test/account/about/','no_identity']
  ]) {
    const f=fixture({landing}); const result=await reader(f.context,email); assert.equal(result.ok,false); assert.equal(result.reason,reason); assert.ok(f.pages.every(p=>p.closed));
  }
});
test('a query hint is never stored as a verified numeric slot', async()=>{
  /* 槽位只信 /u/N/ 路径与根路径语义（根=0 号槽，multi-signin 实证），绝不读 ?authuser= 查询参数——
     用一个错误的 hint=5 放在根路径上：读 hint 会报 5，正确行为是报根语义的 0 */
  const f=fixture({landing:'https://myaccount.google.com/?authuser=5'}); const result=await reader(f.context,email); assert.equal(result.ok,true); assert.equal(result.authuser,0);
});

/* 墙归属判别（2026-12-04 ngongochan 实证）：目标无会话时 authuser 回落默认槽，
   撞上别人重验证墙不能连坐判死。夹具给探测页补 evaluate（墙探针是页面函数，
   这里用 vm 在 DOM Mock 上跑真函数，同 waitForFunction 的夹具哲学） */
function wallFixture({ landing='https://accounts.google.com/v3/signin/confirmidentifier?authuser=0&continue=x', ownerEmail='', verifyYou=true, passwordVisible=false, rendered=true }={}) {
  const mkEl=(visible,text='')=>({textContent:text,parentElement:null,getClientRects:()=>visible?[{}]:[],getAttribute:()=>null});
  const pwEls=passwordVisible?[mkEl(true)]:[];
  const inputEls=rendered?[mkEl(true)]:[];
  const ownerEls=ownerEmail?[mkEl(true,ownerEmail)]:[];
  const bodyText=verifyYou?'Loading Verify it’s you\n'+(ownerEmail?ownerEmail+'\n':'')+'sign in again Next':'Sign in';
  const qsa=(sel)=>{
    if(sel==='input[type="password"]')return pwEls;
    if(sel==='[data-profile-identifier], [data-identifier]')return ownerEls;
    if(['input','button','[role="button"]','iframe','a[href]'].includes(sel))return inputEls;
    return [];
  };
  const pages=[];
  const context={pages:()=>[],cookies:async()=>[],storageState:async()=>({cookies:[],origins:[]}),
    async newPage(){ let at='about:blank';
      const page={closed:false,url:()=>at,close:async()=>{page.closed=true;},goto:async u=>{at=landing;},
        evaluate:async(fn)=>vm.runInNewContext('('+fn.toString()+')',{document:{querySelectorAll:qsa,body:{innerText:bodyText}},getComputedStyle:()=>({display:'block',visibility:'visible'})})()
      }; pages.push(page); return page;
    }};
  return {context,pages};
}
test('verify-you wall owned by ANOTHER account is not attributed to the target; signed_out for re-login', async()=>{
  const f=wallFixture({ownerEmail:'someoneelse@gmail.com'}); const r=await reader(f.context,email);
  assert.equal(r.ok,false); assert.equal(r.state,'session_unconfirmed'); assert.equal(r.reason,'signed_out'); assert.ok(f.pages.every(p=>p.closed));
});
test('verify-you wall owned by the TARGET itself is captcha (user rule)', async()=>{
  const f=wallFixture({ownerEmail:email}); const r=await reader(f.context,email);
  assert.equal(r.ok,false); assert.equal(r.state,'captcha'); assert.equal(r.reason,'captcha');
});
test('recaptcha path wall owned by another account: attribution beats the deterministic path rule', async()=>{
  const f=wallFixture({landing:'https://accounts.google.com/v3/signin/challenge/recaptcha?TL=x',ownerEmail:'someoneelse@gmail.com'}); const r=await reader(f.context,email);
  assert.equal(r.state,'session_unconfirmed'); assert.equal(r.reason,'signed_out');
});
test('recaptcha path wall owned by target: captcha', async()=>{
  const f=wallFixture({landing:'https://accounts.google.com/v3/signin/challenge/recaptcha?TL=x',ownerEmail:email}); const r=await reader(f.context,email);
  assert.equal(r.state,'captcha');
});
test('rendered wall with unreadable owner: never a death misjudgment, falls back to verification review', async()=>{
  const f=wallFixture({ownerEmail:''}); const r=await reader(f.context,email);
  assert.equal(r.ok,false); assert.equal(r.state,'session_unconfirmed'); assert.equal(r.reason,'verification');
});
test('verify-you text but password box visible: not a wall (normal reauth), verification review', async()=>{
  const f=wallFixture({ownerEmail:email,passwordVisible:true}); const r=await reader(f.context,email);
  assert.equal(r.state,'session_unconfirmed'); assert.equal(r.reason,'verification');
});
