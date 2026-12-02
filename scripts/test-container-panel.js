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
fs.writeFileSync(process.env.GUGUGAGA_DB,JSON.stringify({version:2,seq:1,accounts:Object.fromEntries(fixtures.map(a=>[a.id,a])),proxies:{}}));
const {runner} = await import(pathToFileURL(path.join(tmp,'src/runner.js')));
runner.pump = () => {}; // No jobs touch a browser in this test.
let handler;
const original = http.createServer;
try {
  http.createServer = fn => { handler = fn; return {listen() {},close() {}}; };
  await import(pathToFileURL(path.join(tmp,'src/server.js')));
} finally { http.createServer = original; }
async function request(method,url,body) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {method, url, headers:{host:'local.test'}});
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
  const { ContainerSelection, containerMarkup, manualPromptHtml } = await import('../public/container-workbench.js');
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
  const {ContainerSelection,containerMarkup} = await import('../public/container-workbench.js');
  const acc={id:'f',containerChildren:[{id:'a',parentId:'f',email:'a@example.test'}]};
  const jobs=[{id:'2',accountId:'a',action:'shellunlock',state:'queued',params:{containerParent:'f'}},
    {id:'1',accountId:'a',action:'login',state:'running',manual:{parentId:'f',message:'fixture'}}];
  assert.match(containerMarkup(acc,new ContainerSelection(),jobs,String),/data-container-job="1"/);
});

test('actual drawer event handlers post explicit scoped selections independently, even when the dashboard data is empty', async () => {
  const vm = await import('node:vm'); const helpers = await import('../public/container-workbench.js');
  const html = fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const src = fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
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
