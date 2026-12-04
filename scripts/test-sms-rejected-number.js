import { chromium } from 'playwright-core';
import { phoneRejection, fillPhoneAndSubmit, detectSmsStep } from '../src/google/sms-verify.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<h1>Receive an SMS code</h1>
<div>Enter a phone number to get a text message with a verification code.</div>
<label for="phoneNumberId"><span>Phone number</span></label>
<input type="tel" id="phoneNumberId" aria-invalid="true" value="+4497058040101">
<div id="i8" aria-live="polite">
  <div>Sorry, Google didn’t recognize the number you have entered. Please check the country and number.</div>
</div>
<div id="idvanyphoneNext"><button type="button"><span>Next</span></button></div>
</body></html>`;

const b = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const p = await b.newPage();
await p.setContent(PAGE);

const kind = await phoneRejection(p);
console.log(`[1] phoneRejection -> "${kind}"  (期望 rejected_number)`);

const r = await fillPhoneAndSubmit(p, '4497058040102');
console.log(`[2] fillPhoneAndSubmit -> ok=${r.ok} reason="${r.reason || ''}"  (期望 ok=false 且命中不认识该号码)`);

const pass = kind === 'rejected_number' && r.ok === false && /不认识该号码/.test(r.reason || '');
await b.close();
console.log(pass ? '\n✅ 号码被拒 → 立即失败（上层换号）' : '\n❌ 失败');
process.exit(pass ? 0 : 1);
