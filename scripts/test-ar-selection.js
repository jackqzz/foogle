import { chromium } from 'playwright-core';
import { detectSmsStep, chooseSmsMethod, SMS_SEL } from '../src/google/sms-verify.js';

const PAGE = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"></head><body>
<main><h1><span>يجب تأكيد صحة معلوماتك للمتابعة</span></h1>
<div>اختيار طريقة لإثبات الملكية</div>
<ul>
  <li id="qr"><div><span>مسح رمز الاستجابة السريعة ضوئيًا</span><div>لا يلزم إرسال رمز تحقّق إلى Google.</div></div></li>
  <li id="sms"><div><span>تأكيد رقم الهاتف</span><div>سيُرسَل إليك رمز تحقّق. تُمكنك استلام SMS.</div></div></li>
</ul></main>
<script>window.__hits=[];document.querySelectorAll('li').forEach(li=>li.addEventListener('click',()=>{window.__hits.push(li.id);}));</script></body></html>`;

const b = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const p = await b.newPage();
await p.setContent(PAGE);
const step = await detectSmsStep(p);
const clicked = await chooseSmsMethod(p);
const hits = await p.evaluate(() => window.__hits || []);
console.log(`step=${step.step} clicked=${clicked} hits=${JSON.stringify(hits)}`);
const pass = step.step === 'method' && clicked && hits.includes('sms') && !hits.includes('qr');
await b.close();
console.log(pass ? '✅ 阿语 selection：点中「تأكيد رقم الهاتف」，没误点扫码' : '❌ 失败');
process.exit(pass ? 0 : 1);
