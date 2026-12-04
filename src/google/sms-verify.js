/**
 * Google 短信验证环节：取号 → 填号 → 等码 → 填码 → 收尾。
 *
 * 与 smsbower.js 的分工：
 *   smsbower.js  只负责「跟接码平台说话」（纯 HTTP，可离线测）
 *   sms-verify.js 只负责「跟页面说话」（选择器全部集中在 SMS_SEL，方便真机校准）
 *
 * 选择器纪律：Google 的验证页 DOM 经常换 id，所以每个动作都走候选链；
 * 全部落空时 dumpDom 落盘（common.js 已有），下次按快照补候选。
 */

import { config } from '../config.js';
import { logger } from '../util/log.js';
import { clickFirst, fillFirst, pageText, waitAny, hasText, shot, dumpDom, sleep } from './common.js';
import { smsBower, SmsError } from './smsbower.js';
import { submitPhoneProto, submitCodeProto, stashUplevelCtx } from './uplevel-proto.js';
import { detectBoundPhoneChallenge } from '../container-workbench.js';

export const SMS_SEL = {
  // 选验证方式：短信 / 语音 / 身份验证器
  smsMethod: [
    /* 阿语 selection 页实测（2026-12-04 mohamed 截图，hl=ar）两个选项是：
       ① مسح رمز الاستجابة السريعة ضوئيًا  （扫码，我们不点）
       ② تأكيد رقم الهاتف                  （确认电话号码 = 走 SMS，这是目标）
       「رسالة نصية」只出现在**说明文案**里，不是选项标题——靠它匹配会点空。 */
    'li:has-text("تأكيد رقم الهاتف")',
    '[role="option"]:has-text("تأكيد رقم الهاتف")',
    'div[role="link"]:has-text("تأكيد رقم الهاتف")',
    'div[role="button"]:has-text("تأكيد رقم الهاتف")',
    'li:has-text("تأكيد رقم")',
    'li:has-text("短信")',
    'li:has-text("SMS")',
    'li:has-text("رسالة نصية")',
    'li:has-text("الرسائل النصية")',
    'div[role="link"]:has-text("短信")',
    'div[role="button"]:has-text("短信")',
    '[jsname="pS1Yp"]:has-text("短信")',
    'li:has-text("Text message")',
    'div[role="link"]:has-text("Text message")'
  ],
  // 手机号输入
  phoneInput: [
    'input[type="tel"]:not([maxlength="1"])',
    'input[name="phoneNumber"]',
    'input[aria-label*="phone" i]',
    'input[aria-label*="电话"]',
    'input[aria-label*="手机"]',
    'input[aria-label*="رقم الهاتف"]',
    'input[aria-label*="الهاتف"]',
    'input[type="tel"]'
  ],
  // 国家选择器
  countryCombo: [
    'div[role="combobox"]',
    'select',
    '[jsname="oYxtQd"]',
    'div[jsname="V68bde"]'
  ],
  countryInput: ['input[type="text"][role="combobox"]', 'input[aria-label*="国家"]', 'input[aria-label*="Country" i]'],
  // 下一步 / 发送
  next: [
    /* iap 流程里手机号页和验证码页是**两个不同的按钮 id**：
       填号页 = #idvanyphoneNext，验证码页 = #idvanyphoneverifyNext（confirm 后）。
       只补后者会让阿语/其它语言页在填号后点不到提交（实证：填号成功但按钮点不动）。 */
    '#idvanyphoneNext button',
    '#idvanyphoneNext > div > button',
    '#idvanyphoneNext',
    '#idvanyphoneverifyNext button',
    '#idvanyphoneverifyNext',
    '#submit',
    'button[type="submit"]',
    'button:has-text("下一步")',
    'button:has-text("Next")',
    'button:has-text("发送")',
    'button:has-text("Send")',
    'button:has-text("التالي")',
    'button:has-text("إرسال")',
    'div[role="button"]:has-text("التالي")',
    'div[role="button"]:has-text("下一步")'
  ],
  // 验证码输入（Google 常见为多格，也有单格）
  codeInput: [
    '#idvAnyPhonePin',
    'input[name="smsUserPin"]',
    'input[name="totpPin"]',
    'input[name="pin"]',
    'input[aria-label*="验证码"]',
    'input[aria-label*="code" i]',
    'input[aria-label*="إدخال الرمز"]',
    'input[aria-label*="رمز التحقق"]',
    'input[aria-label*="الرمز"]',
    'input[type="tel"][maxlength="1"]',
    'input[type="tel"]'
  ],
  codeNext: [
    '#submit',
    '#idvanyphoneverifyNext button',
    '#idvanyphoneverifyNext > div > button',
    '#idvanyphoneverifyNext',
    'button[type="submit"]',
    'button:has-text("下一步")',
    'button:has-text("验证")',
    'button:has-text("Next")',
    'button:has-text("Verify")',
    'button:has-text("التالي")',
    'button:has-text("تحقّق")',
    'button:has-text("إرسال")'
  ],
  resend: [
    'button:has-text("重新发送")',
    'button:has-text("Resend")',
    'a:has-text("重新发送")',
    'button:has-text("إعادة إرسال")',
    'button:has-text("إعادة الإرسال")'
  ],
  // 换号重试前退回填号步
  otherWay: [
    'button:has-text("尝试其他方式")',
    'button:has-text("Try another way")',
    'div[role="button"]:has-text("尝试其他方式")',
    'button:has-text("重新发送")',
    'button:has-text("Resend")',
    'button:has-text("جرّب طريقة أخرى")',
    'button:has-text("طريقة أخرى")'
  ]
};

/* 阿语页面实测（2026-12-04 mohamed，hl=ar 的 iap/verify 页）：
   标题「تلقّي رمز في رسالة SMS」、输入框 aria-label「إدخال الرمز」、按钮「التالي」、
   号码已发提示「تم إرسال رسالة نصية للتو…」、超限警告「تعذّر إتمام محاولات كثيرة」。
   Google 的语言是跟 hl / 账号偏好走的，不是跟 UA——选择器必须多语候补，不能只认中英。 */
const NEEDLE = {
  codePage: [
    '输入您收到的验证码',
    '输入验证码',
    'Enter the code',
    'Enter the verification code',
    '6 位',
    'G-',
    'تلقّي رمز',
    'إدخال الرمز',
    'تم إرسال رسالة نصية'
  ],
  codeWrong: [
    '验证码错误',
    '验证码无效',
    'Incorrect code',
    'Invalid code',
    '该验证码不正确',
    '代码有误',
    'رمز غير صحيح',
    'الرمز غير صحيح',
    'رمز التحقق غير صالح'
  ],
  phonePage: [
    '输入您的手机号',
    '手机号码',
    'Enter your phone number',
    'phone number',
    '电话号码',
    'رقم الهاتف',
    'إدخال رقم الهاتف'
  ],
  noNumbersThis: [
    '该电话号码无法用于验证',
    '此电话号码无法用于验证',
    "This phone number can't be used",
    '无法使用此电话号码',
    'لا يمكن استخدام رقم الهاتف هذا',
    'لا يمكن استخدام هذا الرقم'
  ],
  tooMany: [
    '尝试次数过多',
    'Too many attempts',
    '请稍后再试',
    'تعذّر إتمام محاولات كثيرة',
    'محاولات كثيرة',
    'عدد كبير جدًا من المحاولات'
  ],
  /* 号码被 Google 判「验证次数过多」——号码层面的废号，不是账号问题，换号立刻有用。
     实证原文：This number has been used too many times for verification.
     Enter a different phone number where you can receive a text message.
     命中必须立刻弃号换下一个：留着干等只会白烧接码费。 */
  /* 号码不被 Google 识别——号段/格式层面直接拒，换号立刻有用。
     实机原文：Sorry, Google didn't recognize the number you have entered.
     Please check the country and number.（填号页 #phoneNumberId 旁 aria-live 区） */
  numberNotRecognized: [
    "didn't recognize the number",
    "did not recognize the number",
    'recognize the number you have entered',
    'check the country and number',
    '无法识别该号码',
    '请检查国家/地区代码和电话号码'
  ],
  numberUsedTooMany: [
    'used too many times',
    'has been used too many times',
    'Enter a different phone number',
    'Enter a different phone',
    '验证次数过多',
    '已多次用于验证',
    '多次用于验证',
    '请输入其他电话号码',
    '请输入其他手机号码',
    '请另换一个手机号',
    'استخدام هذا الرقم مرات كثيرة',
    'رقم آخر'
  ]
};

/**
 * 填号阶段被 Google 拒的具体原因。
 * 区分两类，处置不同：
 *   no_numbers     —— 该号码不可用于验证（号段/风控拒收）→ 换号
 *   used_too_many  —— 该号码验证次数过多（号被别人烧烂）→ 换号，更硬的信号
 *   ''             —— 没被拒
 */
export async function phoneRejection(page) {
  if (await hasText(page, NEEDLE.noNumbersThis)) return 'no_numbers';
  if (await hasText(page, NEEDLE.numberUsedTooMany)) return 'used_too_many';
  if (await hasText(page, NEEDLE.numberNotRecognized)) return 'rejected_number';
  return '';
}

/**
 * 本地版可见性查找：遍历同名选择器的所有匹配节点，而不是只看 .first()。
 * Google 的验证页会把「填号」和「填码」两个 tel 输入都留在 DOM 里靠 hidden 切换，
 * 只看第一个匹配会一路判空。
 */
async function anyVisible(page, sels, { limit = 6 } = {}) {
  for (const sel of sels) {
    try {
      const loc = page.locator(sel);
      const n = Math.min(await loc.count(), limit);
      for (let i = 0; i < n; i++) {
        if (await loc.nth(i).isVisible().catch(() => false)) return { sel, index: i, loc: loc.nth(i) };
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
}

async function fillVisible(page, sels, value, { timeout = 10000, label = '' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const hit = await anyVisible(page, sels);
    if (hit) {
      try {
        await hit.loc.click({ timeout: 3000 }).catch(() => {});
        await hit.loc.fill('');
        await hit.loc.type(String(value), { delay: 30 });
        if (label) logger.dim(`  填入 ${label} <- ${hit.sel}[${hit.index}]`);
        return hit.sel;
      } catch {
        /* 继续轮询 */
      }
    }
    await sleep(300);
  }
  if (label) logger.warn(`  填值失败: ${label}`);
  return null;
}

/** 判断当前是哪一步：phone | code | method | unknown */
export async function detectSmsStep(page) {
  stashUplevelCtx(page); // 顺路快照 selection URL——协议层 continue/TL1 的唯一来源
  const text = await pageText(page);
  const low = text.toLowerCase();
  const has = (arr) => arr.some((n) => low.includes(String(n).toLowerCase()));

  const codeInput = await waitAny(page, SMS_SEL.codeInput, { timeout: 300 });
  const phoneInput = await waitAny(page, SMS_SEL.phoneInput, { timeout: 300 });
  const methodVisible = await anyVisible(page, SMS_SEL.smsMethod);

  if (has(NEEDLE.codePage) || (codeInput && !has(NEEDLE.phonePage) && (await anyVisible(page, SMS_SEL.resend)))) {
    return { step: 'code', text };
  }
  /* 方式项可见 = 方式选择页，必须判在 phone 文本针之前——真实方法页的选项文案
     就是 "Verify your phone number"，phonePage 文本针在方法页上必然误中，
     误判 phone 步 = 跳过方式选择直接填号 = 往不存在的输入框填空（christekus474 r2 实证） */
  if (methodVisible && !phoneInput) return { step: 'method', text };
  if (phoneInput) return { step: 'phone', text };
  if (has(NEEDLE.phonePage)) return { step: 'phone', text };
  if (methodVisible) return { step: 'method', text };
  if (codeInput) return { step: 'code', text };
  return { step: 'unknown', text };
}

/** 在「选择验证方式」页点短信 */
export async function chooseSmsMethod(page) {
  const hit = await clickFirst(page, SMS_SEL.smsMethod, { timeout: 6000, label: '选择短信方式' });
  if (hit) await sleep(800);
  return Boolean(hit);
}

/** 选国家（可选）。dial 形如 '+86'，iso 形如 'CN' */
export async function selectCountry(page, { dial = '', iso = '' } = {}) {
  if (!dial && !iso) return false;
  const combo = await waitAny(page, SMS_SEL.countryCombo, { timeout: 1500 });
  if (!combo) return false;
  try {
    await page.locator(combo).first().click({ timeout: 3000 });
    await sleep(300);
    const typed = await fillFirst(page, SMS_SEL.countryInput, dial || iso, { timeout: 2500, label: '国家搜索' });
    if (!typed) return false;
    const opt = page
      .locator(`li:has-text("${dial || iso}"), div[role="option"]:has-text("${dial || iso}")`)
      .first();
    if (await opt.count().catch(() => 0)) {
      await opt.click({ timeout: 3000 }).catch(() => {});
      await sleep(400);
      return true;
    }
  } catch {
    /* 选国家失败不阻断，直接填完整号码再试 */
  }
  return false;
}

/**
 * 填手机号并提交。
 * phone 是纯数字国际号码（如 79991234567），会自动补 '+'。
 */
export async function fillPhoneAndSubmit(page, phone, { dial = '', iso = '' } = {}) {
  // 国际号带 '+' 逐字键入时 Google 会自动识别并切换国家区号——比下拉选择可靠
  // （下拉交互会搅乱输入焦点，且 combo 搜索在这套 UI 上极不稳定，已实测验证）
  /* 弹跳修复（实证）：idv_xdevice 重写后 Google 重定向链不稳，页面会在 iap↔qrcode 之间
     弹跳几秒——填号撞上 qrcode 相位就找不到输入框。填前若见 qrcode 一律重写回去，
     并把输入框等待放宽到弹跳稳定。 */
  if (/challenge\/iap\/qrcode/.test(page.url() || '')) {
    await page.goto(page.url().replace('/challenge/iap/qrcode', '/challenge/iap').replace(/&idv_xdevice=[^&]*/g, '') + '&idv_xdevice=1', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
    await sleep(2500);
  }
  /* 僵尸页检测（实证）：Loading 遮罩（.VfPpkd-IE5DDf）不消失 = 页面 JS 引导没完成，
     点什么都打在遮罩上、填了也提交不了。等它退；不退直接 bail，别烧号。 */
  for (let i = 0; i < 10; i++) {
    const overlay = await page.locator('.VfPpkd-IE5DDf:visible').count().catch(() => 0);
    if (!overlay) break;
    if (i === 9) return { ok: false, reason: '页面 Loading 遮罩不消失（僵尸会话），需重开挑战' };
    await sleep(1500);
  }
  const value = String(phone).startsWith('+') ? String(phone) : `+${phone}`;
  const field = await fillVisible(page, SMS_SEL.phoneInput, value, { timeout: 25000, label: '手机号' });
  if (!field) return { ok: false, reason: '找不到手机号输入框' };
  const clicked = await clickFirst(page, SMS_SEL.next, { timeout: 8000, label: '提交手机号' });
  if (!clicked) return { ok: false, reason: '找不到提交按钮' };
  /* 服务端拒绝快速探测（S2 容器实证）：会话状态机没切到短信通道时，提交后
     几秒内弹 "Something went wrong"——不检出就会误以为提交成功，
     傻等 90 秒接码平台轮询直到超时退款，白白烧掉一个号的租借窗口。 */
  for (let i = 0; i < 5; i++) {
    await sleep(1200);
    const txt = await pageText(page).catch(() => '');
    if (/something went wrong|出错了|出现意外错误|try again/i.test(txt)) {
      return { ok: false, reason: '提交手机号被服务端拒绝（Something went wrong，会话未在短信通道）' };
    }
    if (/didn'?t recognize the number|did not recognize the number|check the country and number/i.test(txt)) {
      return { ok: false, reason: "Google 不认识该号码（didn't recognize the number），立即换号" };
    }
    /* 「验证次数过多」与上同类：共享号段被前人烧烂，重填同号毫无意义。
       必须在快检窗内识别——漏出去就会对着废号空等满接码轮询再退款（用户实证）。 */
    if (/used too many times|has been used too many|enter a different phone/i.test(txt)) {
      return { ok: false, reason: '该号码已被 Google 用太多次（used too many times），立即换号' };
    }
    if (await waitAny(page, SMS_SEL.codeInput, { timeout: 400 })) break; // 已进验证码页 = 提交被接受
  }
  return { ok: true, value };
}

/** 填验证码并提交 */
export async function fillCodeAndSubmit(page, code) {
  const s = String(code).trim();
  // Google 的 6 位码有时是 6 个单格输入
  const singles = page.locator('input[type="tel"][maxlength="1"]');
  const n = await singles.count().catch(() => 0);
  if (n >= 4) {
    for (let i = 0; i < Math.min(n, s.length); i++) {
      await singles.nth(i).fill(s[i]).catch(() => {});
      await sleep(60);
    }
    logger.dim(`  已逐格填入 ${s.length} 位验证码`);
  } else {
    const field = await fillVisible(page, SMS_SEL.codeInput, s, { timeout: 10000, label: '验证码' });
    if (!field) return { ok: false, reason: '找不到验证码输入框' };
  }
  const clicked = await clickFirst(page, SMS_SEL.codeNext, { timeout: 8000, label: '提交验证码' });
  await sleep(1500);
  return { ok: Boolean(clicked), submitted: Boolean(clicked) };
}

/** 判断验证码是否被拒 */
export async function codeRejected(page) {
  return Boolean(await hasText(page, NEEDLE.codeWrong));
}

/**
 * 完整闭环：取号 → 填号 → 等码 → 填码。
 * 任何失败路径都会尝试 setStatus=8 退款（config.sms.autoCancelOnFail）。
 *
 * @returns {Promise<{ok:boolean, detail:string, phone?:string, activationId?:string, code?:string, state:string}>}
 */
export async function runSmsVerification(page, account = {}, opts = {}) {
  const cfg = config.sms || {};
  if (cfg.enabled === false && !opts.force) {
    return { ok: false, state: 'disabled', detail: 'config.sms.enabled = false' };
  }
  const cli = opts.client || smsBower();
  if (!cli.ready) {
    return { ok: false, state: 'no_key', detail: '未配置 SMSBower api_key' };
  }

  const tag = account.email || 'account';
  const progress = opts.onProgress || (() => {});
  const maxNumbers = Math.max(1, Number(opts.maxNumbers ?? cfg.maxNumbers ?? 3));
  const codeTimeoutMs = Number(opts.codeTimeoutMs ?? cfg.codeTimeoutMs ?? 600000);
  const intervalMs = Number(opts.intervalMs ?? cfg.pollIntervalMs ?? 5000);
  const attemptsPerNumber = Math.max(1, Number(cfg.fillNumberAttempts || 1));
  const rounds = [];

  // 0) 起始步骤只记日志——方式选择必须在每个轮次内做：
  //    换号退回（backToPhoneStep）经常落在 method 选择页而非填号页，
  //    不重选短信就直接填号 = 往没有输入框的页面填空（christekus474 实证 r2 死因）
  const step0 = await detectSmsStep(page);
  logger.dim(`  [${tag}] 短信环节起始步骤: ${step0.step}`);
  const bound0 = detectBoundPhoneChallenge(page.url(), step0.text);
  if (bound0.matched) {
    logger.warn(`  [${tag}] 检测到原绑定手机号验证（${bound0.reason}），直接跳过不取号`);
    return { ok: false, state: 'bound_phone', skipped: true, detail: `账号已绑定原手机号（${bound0.reason}），无法通过接码验证，已跳过`, rounds };
  }

  for (let round = 1; round <= maxNumbers; round++) {
    let act = null;
    try {
      if (typeof page.isClosed === 'function' && page.isClosed()) {
        return { ok: false, state: 'page_closed', detail: '验证页面已关闭，停止取号', rounds };
      }
      /* 每轮开头重新定位步骤：method → 点短信；code（上一轮的残页）→ 退 phone */
      let stepNow0 = await detectSmsStep(page);
      /* 页面主体没渲染（selection 页 loading 卡住时 DOM 只剩页脚）：reload 一次再判。
         不补这一步会直接进入取号→填号，撞「找不到手机号输入框」，白烧一个号（mohamed 实证）。 */
      if (stepNow0.step === 'unknown' && /uplevelingstep|challenge\/iap/i.test(page.url())) {
        logger.dim(`  [${tag}] 第 ${round} 轮开头页面主体未渲染（只剩页脚），reload 重试`);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await sleep(2200);
        stepNow0 = await detectSmsStep(page);
      }
      const boundBefore = detectBoundPhoneChallenge(page.url(), stepNow0.text);
      if (boundBefore.matched) {
        logger.warn(`  [${tag}] 检测到原绑定手机号验证（${boundBefore.reason}），直接跳过不取号`);
        return { ok: false, state: 'bound_phone', skipped: true, detail: `账号已绑定原手机号（${boundBefore.reason}），无法通过接码验证，已跳过`, rounds };
      }
      if (stepNow0.step === 'method') {
        const picked = await chooseSmsMethod(page);
        if (!picked) logger.warn(`  [${tag}] 第 ${round} 轮没点到短信方式，继续尝试直接填号`);
        await sleep(800);
        const afterTxt = await pageText(page).catch(() => '');
        const boundAfter = detectBoundPhoneChallenge(page.url(), afterTxt);
        if (boundAfter.matched) {
          logger.warn(`  [${tag}] 点选短信后落入原绑定手机号验证（${boundAfter.reason}），直接跳过不取号`);
          return { ok: false, state: 'bound_phone', skipped: true, detail: `账号已绑定原手机号（${boundAfter.reason}），无法通过接码验证，已跳过`, rounds };
        }
      }
      progress({ phase: 'get-number', round, maxNumbers });
      logger.step(`[${tag}] 第 ${round}/${maxNumbers} 次取号（${cli.service} / country=${cli.country}）`);
      act = await cli.getNumber(opts.getNumber || {});
      logger.ok(`  [${tag}] 取到 ${act.phone}（激活 ${act.id}）`);
      progress({ phase: 'number', round, phone: act.phone, activationId: act.id });

      // 1) 填号：协议优先（B4hajb 直发），失败/上下文不齐回落 DOM 填表。
      //    协议成功的判定 = 导航到 verify URL 后 DOM 渲染出验证码步（server 态已推进）。
      let filled = { ok: false, reason: '未尝试' };
      const proto = await submitPhoneProto(page, act.phone).catch((e) => ({ ok: false, detail: String(e.message || e) }));
      if (proto.ok) {
        const verifyUrl = (page.url() || '').replace('/challenge/iap/qrcode', '/challenge/iap').replace('/challenge/iap', '/challenge/iap/verify');
        await page.goto(verifyUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(2500);
        const st = await detectSmsStep(page);
        if (st.step === 'code') {
          filled = { ok: true, value: act.phone };
          logger.ok(`  [${tag}] 协议提交手机号被接受（verify 步已现）`);
        } else if (await hasText(page, NEEDLE.noNumbersThis)) {
          filled = { ok: false, reason: 'Google 拒绝该号码（协议路径）' };
        } else if (await hasText(page, NEEDLE.numberUsedTooMany)) {
          filled = { ok: false, reason: '该号码验证次数过多（协议路径）' };
        } else {
          logger.dim(`  [${tag}] 协议送号后未现 verify 步（${st.step}），回落 DOM 填表`);
        }
      } else {
        logger.dim(`  [${tag}] 协议路径不可用（${proto.detail}），走 DOM 填表`);
      }
      for (let i = 0; !filled.ok && i < attemptsPerNumber; i++) {
        filled = await fillPhoneAndSubmit(page, act.phone, opts.country || {});
        if (filled.ok) break;
        logger.warn(`  [${tag}] 填号失败(${i + 1}/${attemptsPerNumber}): ${filled.reason}`);
        // 号码本身被拒（不被识别 / 会话未切通道）：重填同一个号毫无意义，直接换号
        if (/不认识该号码|Something went wrong|用太多次/i.test(filled.reason || '')) break;
        await sleep(800);
      }
      if (!filled.ok) {
        await shot(page, account, 'sms-fill-phone-failed');
        await dumpDom(page, account, 'sms-fill-phone-failed');
        throw new Error(`填号失败: ${filled.reason}`);
      }

      /* 填号后复核：Google 的两类号码拒绝都必须在「等码」之前收口，
         否则会对着一个已经废掉的号空等满 codeTimeoutMs 再退款。
         拒绝文案是 batchexecute 回包后异步渲染的——一次性快照遇到慢服务端会漏，
         短轮询覆盖慢半拍（fillPhoneAndSubmit 快检窗只兜住了它返回前已渲染的情形）。 */
      let rejectKind = '';
      for (let ri = 0; ri < 5 && !rejectKind; ri++) {
        rejectKind = await phoneRejection(page);
        if (!rejectKind) {
          // 验证码输入框已出现 = 提交明确被接受，不必再等拒绝文案
          if (await waitAny(page, SMS_SEL.codeInput, { timeout: 300 })) break;
          await sleep(900);
        }
      }
      if (rejectKind === 'no_numbers') throw new Error('Google 拒绝该号码');
      if (rejectKind === 'used_too_many')
        throw new Error('该号码已被 Google 用太多次（used too many times），直接换号');
      if (rejectKind === 'rejected_number')
        throw new Error("Google 不认识该号码（didn't recognize the number），直接换号");

      // 2) 告知平台短信开始发送
      await cli.ready_(act.id).catch((e) => logger.dim(`  ready 失败: ${e.message}`));

      // 3) 等码（可能很久）
      logger.step(`[${tag}] 等待短信（最长 ${Math.round(codeTimeoutMs / 1000)}s）`);
      progress({ phase: 'waiting-code', round, phone: act.phone });
      const wait = await cli.waitCode(act.id, {
        timeoutMs: codeTimeoutMs,
        intervalMs,
        onTick: (st, i) => {
          if (i % 6 === 0) {
            logger.dim(`  [${tag}] 等待中… (${st.state}, 第 ${i} 次)`);
            progress({ phase: 'waiting-code', round, phone: act.phone, tick: i });
          }
        }
      });
      if (!wait.ok) throw new Error(`等码失败: ${wait.state}（${wait.attempts} 次 / ${Math.round(wait.waitedMs / 1000)}s）`);
      logger.ok(`  [${tag}] 收到验证码 ${String(wait.code).slice(0, 2)}****`);

      // 4) 填码：协议优先（WZfWSd 信标 + B4hajb），回落 DOM。
      //    协议成功的判定 = reload 后不再渲染 code 步（server 态已前进）；
      //    仍在 code 步且出现拒绝文案 = 验证码被拒。
      const stepNow = await detectSmsStep(page);
      if (stepNow.step !== 'code') logger.warn(`  [${tag}] 当前页面不像验证码页（${stepNow.step}），仍尝试填入`);
      let sent = { ok: false };
      const protoC = await submitCodeProto(page, wait.code).catch((e) => ({ ok: false, detail: String(e.message || e) }));
      if (protoC.ok) {
        await sleep(2000);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(2500);
        const st2 = await detectSmsStep(page);
        if (st2.step === 'code' && (await codeRejected(page))) {
          throw new Error('验证码被拒（协议路径）');
        }
        if (st2.step !== 'code') {
          sent = { ok: true };
          logger.ok(`  [${tag}] 协议提交验证码被接受（页面已离开 code 步）`);
        } else {
          logger.dim(`  [${tag}] 协议送码后仍停在 code 步（无拒绝文案），回落 DOM 填码`);
        }
      } else {
        logger.dim(`  [${tag}] 协议送码不可用（${protoC.detail}），走 DOM 填码`);
      }
      if (!sent.ok) {
        sent = await fillCodeAndSubmit(page, wait.code);
        if (!sent.ok) throw new Error('填码失败: 找不到输入框或提交按钮');
        if (await codeRejected(page)) throw new Error('验证码被拒');
      }

      await cli.complete(act.id).catch((e) => logger.dim(`  complete 失败: ${e.message}`));
      logger.ok(`  [${tag}] 短信验证已提交`);
      progress({ phase: 'done', round, phone: act.phone });
      return {
        ok: true,
        state: 'submitted',
        detail: `已用 ${act.phone} 提交验证码`,
        phone: act.phone,
        activationId: act.id,
        code: wait.code,
        rounds
      };
    } catch (e) {
      rounds.push({ round, phone: act?.phone, error: e.message });
      if (act && cfg.autoCancelOnFail !== false) {
        const c = await cli.cancelRespectingWindow(act.id, { createdAt: act.createdAt, minAgeMs: cli.minAgeMs });
        if (c?.deferred) {
          logger.warn(`  [${tag}] 激活 ${act.id} 已登记延时退款（${Math.round((c.waitMs || 0) / 1000)}s 后自动退）`);
        }
      }
      await shot(page, account, `sms-verify-fail-r${round}`).catch(() => {});
      if (round === maxNumbers) {
        return {
          ok: false,
          state: 'error',
          detail: `${e.message}（已试 ${maxNumbers} 个号）`,
          phone: act?.phone,
          activationId: act?.id,
          rounds
        };
      }
      logger.warn(`  [${tag}] 第 ${round} 个号失败: ${e.message}，换号重试`);
      await backToPhoneStep(page).catch(() => {});
    }
  }
  return { ok: false, state: 'exhausted', detail: '号码用尽', rounds };
}

/** 换号重试前，尽力退回「填手机号」这一步。
 *  method 也算成功——方式选择由轮次开头的 chooseSmsMethod 负责。
 *  goBack 是最后手段且慎用：单页挑战流里它会把页面导航没（fixture 实证回空白页），
 *  只有 otherWay 点不动时才走，且落地后 method/phone 都认。 */
export async function backToPhoneStep(page) {
  const ok = (s) => s === 'phone' || s === 'method';
  const step = await detectSmsStep(page);
  if (ok(step.step)) return true;
  const back = await clickFirst(page, SMS_SEL.otherWay, { timeout: 3000, label: '换一种验证方式' });
  if (back) {
    await sleep(900);
    if (ok((await detectSmsStep(page)).step)) return true;
  }
  /* reload 优先于 goBack（2026-12-04 mohamed 实证）：
     验证码页等码超时后，goBack 会退回 uplevelingstep/selection，而那一页此时
     主体渲染不出来——DOM 里只剩页脚（معلومات إضافية…/تمرير لأسفل/المساعدة），
     既没有短信选项也没有输入框，下一轮直接「找不到手机号输入框」白烧一个号。
     reload 当前挑战页才是安全出口：它要么回到填号步，要么把 selection 重新拉一遍。 */
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  await sleep(1200);
  if (ok((await detectSmsStep(page)).step)) return true;
  // selection 主体是异步渲染的，再给一轮时间（loading 条 `جارٍ التحميل` 走完）
  await sleep(2500);
  if (ok((await detectSmsStep(page)).step)) return true;
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
  await sleep(700);
  return ok((await detectSmsStep(page)).step);
}
export default {
  SMS_SEL,
  detectSmsStep,
  chooseSmsMethod,
  selectCountry,
  fillPhoneAndSubmit,
  fillCodeAndSubmit,
  codeRejected,
  runSmsVerification
};
