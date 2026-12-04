import { chromium } from 'playwright-core';
import { chooseSmsMethod, detectSmsStep } from '../src/google/sms-verify.js';

// 阿语「验证方式选择」页：短信 / 语音通话 两个选项
const AR_METHOD = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"></head><body>
<main><h1><span>اختر طريقة للتحقّق</span></h1>
<ul role="listbox">
  <li role="option" jsname="pS1Yp"><div><span>رسالة نصية</span><div>سيتم إرسال رمز إلى رقم هاتفك</div></div></li>
  <li role="option"><div><span>مكالمة صوتية</span><div>سنتصل بك برمز</div></div></li>
</ul>
</main>
<script>
  window.__picked = null;
  document.querySelectorAll('li[role="option"]').forEach(li => {
    li.addEventListener('click', () => { window.__picked = li.innerText.trim().slice(0,20); });
  });
</script>
</body></html>`;

const b = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const p = await b.newPage();
await p.setContent(AR_METHOD);
const step = await detectSmsStep(p);
const picked = await chooseSmsMethod(p);
const what = await p.evaluate(() => window.__picked);
console.log(`步骤判定: ${step.step}（期望 method）`);
console.log(`点短信方式: ${picked}  实际点中: ${what}`);
const pass = step.step === 'method' && picked && /رسالة/.test(String(what));
await b.close();
console.log(pass ? '\n✅ 阿语方式选择页：点中「رسالة نصية」' : '\n❌ 失败');
process.exit(pass ? 0 : 1);
