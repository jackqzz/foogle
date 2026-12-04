import { chromium } from 'playwright-core';
import { detectSmsStep, fillPhoneAndSubmit } from '../src/google/sms-verify.js';

// 阿语「填手机号」页：真实 iap 结构，提交按钮 id = idvanyphoneNext（与验证码页不同）
const AR_PHONE = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"></head><body>
<main><h1><span>إثبات هويتك</span></h1>
<div>أدخل رقم الهاتف الذي يمكننا استخدامه للتحقّق</div>
<div class="aXBtI">
  <span class="A37UZe">+44</span>
  <div class="Xb9hP">
    <input type="tel" class="whsOnd zHQkBf" name="phoneNumber"
           aria-label="رقم الهاتف" id="idvAnyPhoneNumber" autocomplete="off">
  </div>
</div>
<div class="O1Slxf"><div class="TNTaPb">
  <div id="idvanyphoneNext" class="XjS9D" role="button">
    <div data-is-touch-wrapper="true">
      <button class="VfPpkd-LgbsSe nCP5yc" type="button"><span jsname="V67aGc">التالي</span></button>
    </div>
  </div>
</div></div>
</main>
<script>
  window.__clicks = 0;
  document.getElementById('idvanyphoneNext').addEventListener('click', () => { window.__clicks++; });
</script>
</body></html>`;

const b = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const p = await b.newPage();
await p.setContent(AR_PHONE);

const step = await detectSmsStep(p);
const r = await fillPhoneAndSubmit(p, '447480018941');
const val = await p.inputValue('#idvAnyPhoneNumber').catch(() => '');
const clicks = await p.evaluate(() => window.__clicks);
console.log(`步骤判定: ${step.step}（期望 phone）`);
console.log(`填号+提交: ok=${r.ok} 按钮点击=${clicks} 输入值=${val}`);
const pass = step.step === 'phone' && r.ok && clicks >= 1 && val.includes('447');
await b.close();
console.log(pass ? '\n✅ 阿语手机号页：填号 + 点「التالي」通过' : '\n❌ 失败');
process.exit(pass ? 0 : 1);

