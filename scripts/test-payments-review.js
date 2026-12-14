// All documents and requests are fulfilled locally. Never attach to an account browser.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { closePaymentsProfile } from '../src/google/payments.js';
import { paymentsStatDecision } from '../src/chain-plan.js';
import { manualPromptHtml } from './fixtures/legacy-console/container-workbench.js';

let browser;
const url = 'https://pay.google.com/gp/w/u/0/home/settings';
const closed = '<h2>Your payments profile is closed</h2>';
const form = '<div role="dialog"><h2>Close payments profile</h2><button>Confirm</button></div>';
const settings = (script='') => `<button>Close help</button><a href="#" id="entry">Close payments profile</a>
  <script>document.querySelector('#entry').onclick=e=>{e.preventDefault();${script}}</script>`;
before(async()=>{
  config.artifactsDir = mkdtempSync(join(tmpdir(), 'payments-offline-'));
  browser = await chromium.launch({channel:'chrome'});
});
after(async()=>browser?.close());

async function check(html, expected, {recheck=html, popup=form, action, status=200}={}) {
  const context=await browser.newContext({serviceWorkers:'block',offline:true});
  try {
    let reads=0;
    const clicks=[];
    await context.exposeFunction('trackClick', name=>clicks.push(name));
    await context.addInitScript(()=>document.addEventListener('click', e=>window.trackClick(e.target.id || e.target.tagName),true));
    await context.route('**/*', route=>{
      const u = route.request().url();
      if (u===url) return route.fulfill({contentType:'text/html',body:++reads===1?html:recheck});
      if (u.startsWith('https://pay.google.com/fixture')) return route.fulfill({status,contentType:'text/html',body:popup});
      return route.abort();
    });
    const page=await context.newPage();
    const listeners=()=>[context.listenerCount('request'),context.listenerCount('response'),context.listenerCount('requestfailed'),page.listenerCount('popup')];
    const initial=listeners();
    const progress=[];
    const r=await closePaymentsProfile({email:'offline@example.test'},page,{
      url,waitMs:750,reviewMs:600,onReview:async message=>{
        progress.push(message);
        if (action) await action(page);
      }
    });
    assert.equal(r.state,expected,r.detail);
    assert.equal(paymentsStatDecision(r).countClosed,expected==='closed');
    assert.equal(r.ok,['closed','already_closed','no_profile'].includes(expected));
    assert.deepEqual(listeners(),initial);
    assert.ok(clicks.length<=1 && clicks.every(c=>c==='entry'),JSON.stringify(clicks));
    assert.doesNotMatch(JSON.stringify(r),/SECRET|example\.test|https?:|cookie/i);
    return {r,progress,reads,clicks};
  } finally { await context.close(); }
}

test('payment review does not show unrelated login or terminal buttons',()=>{
  const html=manualPromptHtml({state:'running',action:'chain',manual:{kind:'payments',message:'核对付款资料'}}, String);
  assert.match(html,/核对付款资料/);
  assert.doesNotMatch(html,/data-container-answer/);
});
test('unchanged settings and a help button are not confirmation',async()=>{
  const {clicks}=await check(settings(),'no_transition');
  assert.deepEqual(clicks,['entry']);
});
test('a popup is reported at its actual location', async()=>{
  const {progress,r}=await check(settings(`window.open('/fixture?SECRET')`),'payment_review');
  assert.match(progress[0],/新窗口/);
  assert.ok(r.trace.some(e=>e.source==='popup' && e.type==='document' && e.status===200));
});
test('an unrelated popup is never described as payment confirmation',async()=>{
  const {progress}=await check(settings(`window.open('/fixture')`),'unexpected_page',{popup:'Help'});
  assert.deepEqual(progress,[]);
});
test('ambiguous links must not be clicked',async()=>{
  const {clicks}=await check(settings()+'<a>Close payments profile</a>','ambiguous');
  assert.deepEqual(clicks,[]);
});
test('a hidden sign-in frame cannot trigger the review prompt',async()=>{
  const {progress}=await check(settings(`document.body.insertAdjacentHTML('beforeend','<iframe hidden src="/fixture"></iframe>')`),'no_transition',{popup:'<input type="password">'});
  assert.deepEqual(progress,[]);
});
test('a visible frame is reported at its actual location', async()=>{
  const {progress}=await check(settings(`document.body.insertAdjacentHTML('beforeend','<iframe src="/fixture"></iframe>')`),'payment_review');
  assert.match(progress[0],/嵌入/);
});
test('no automatic consent, selection or submission',async()=>{
  const body=`<div role="dialog">Close payments profile<select><option>A</option><option>B</option></select><input type="checkbox"><button>Confirm</button></div>`;
  const {progress}=await check(settings(`document.body.innerHTML='${body}'`),'payment_review',{action:async page=>{
    assert.equal(await page.locator('input').isChecked(),false);
    assert.equal(await page.locator('select').inputValue(),'A');
  }});
  assert.match(progress[0],/当前/);
});
test('verification and business restrictions have separate outcomes',async()=>{
  await check(settings(`document.body.innerHTML='<input type="password">'`),'need_reauth');
  await check(settings(`document.body.innerText='Your payments profile cannot be closed'`),'blocked');
});
test('ordinary Add payment method text does not prove closure',async()=>{
  await check('<div>Add a payment method</div>','no_entry');
});
test('pre-existing closure does not increment stats',async()=>{
  await check(closed,'already_closed');
});
test('fresh settings must corroborate a positive result',async()=>{
  const html=settings(`document.body.innerHTML='${form}'`);
  const action=page=>page.setContent(closed);
  await check(html,'unconfirmed',{action,recheck:settings()});
  const {reads}=await check(html,'closed',{action,recheck:closed});
  assert.equal(reads,2);
});
test('losing the window during review is not closure',async()=>{
  await check(settings(`document.body.innerHTML='${form}'`),'interrupted',{action:page=>page.close()});
});
test('trace contains request status, not paths, headers, body or raw response',async()=>{
  const {r}=await check(settings(`fetch('/fixture?SECRET',{headers:{'x-test':'SECRET'},method:'POST',body:'SECRET'})`),'no_transition',{status:503,popup:'SECRET'});
  assert.ok(r.trace.some(e=>e.status===503 && Number.isFinite(e.ms)));
});
