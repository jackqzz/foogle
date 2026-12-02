/**
 * Google 登录页真实 DOM 抓取 + SEL/NEEDLE 逐条探测（只读 GET，不登录、不提交凭据）
 * 用法: node docs/google-dom/crawl.mjs
 * 产物: docs/google-dom/<name>.json / <name>.html
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';

const OUT = path.resolve('docs/google-dom');
fs.mkdirSync(OUT, { recursive: true });

const PAGES = [
  {
    name: 'signin-v2-identifier',
    url: 'https://accounts.google.com/signin/v2/identifier?hl=zh-CN&flowName=GlifWebSignIn&flowEntry=ServiceLogin&continue=https%3A%2F%2Fmyaccount.google.com%2F'
  },
  { name: 'signin-bare', url: 'https://accounts.google.com/signin' },
  { name: 'myaccount', url: 'https://myaccount.google.com/' },
  { name: 'family-invite', url: 'https://families.google.com/family/invite' },
  { name: 'pay-settings', url: 'https://pay.google.com/gp/w/u/0/home/settings' }
];

// src/google/login.js 的 SEL（逐字复制，不改）
const SEL = {
  emailInput: ['input[type="email"]', '#identifierId', 'input[name="identifier"]'],
  emailNext: ['#identifierNext button', '#identifierNext', 'button:has-text("下一步")', 'button:has-text("Next")'],
  passwordInput: [
    'input[type="password"]:not([aria-hidden="true"])',
    '#password input[name="Passwd"]',
    'input[name="Passwd"]',
    'input[type="password"]'
  ],
  passwordNext: ['#passwordNext button', '#passwordNext', 'button:has-text("下一步")', 'button:has-text("Next")'],
  totpInput: [
    'input[name="totpPin"]',
    '#totpPin',
    'input[id="idvPin"]',
    'input[aria-label*="验证码"]',
    'input[aria-label*="code" i]',
    'input[type="tel"]'
  ],
  totpNext: [
    '#totpNext button',
    '#totpNext',
    'button:has-text("下一步")',
    'button:has-text("Next")',
    'button:has-text("验证")'
  ],
  accountTile: ['div[data-identifier]', 'li[data-identifier]', 'div[jsname="PLP4Pd"]']
};

// src/google/login.js 的 NEEDLE（逐字复制，不改）
const NEEDLE = {
  badPassword: ['密码不正确', '您输入的密码不正确', 'Wrong password', 'Incorrect password', '密码错误'],
  noAccount: ['找不到您的 Google 账号', '找不到该 Google 账号', "Couldn't find your Google Account", '输入有效的电子邮件'],
  blocked: ['此浏览器或应用可能不安全', 'This browser or app may not be secure', '无法验证此浏览器', "Couldn't sign you in", '无法让您登录'],
  suspended: ['您的账号已停用', 'Account disabled', '账号已被停用', '您的账号已被暂停'],
  suspicious: ['异常活动', 'unusual activity', '可疑活动', '为了帮助保护您的账号'],
  verify: [
    '确认是您本人', 'Verify it', "Verify it's you", '使用您的手机', '检查您的手机', '两步验证',
    '2-Step Verification', '输入您收到的验证码', '安全检查', 'Security check'
  ],
  captcha: ['输入您看到的字符', 'unusual traffic', '异常流量', '不是机器人', 'reCAPTCHA', '确认您不是机器人'],
  otpPage: ['身份验证器', 'Authenticator', '输入验证码', 'Enter the code', '获取验证码']
};

const ANTI = ['/signin/rejected', 'captcha', 'unusual traffic', '此浏览器或应用可能不安全', 'This browser or app may not be secure'];

/* ---------------- 页面内采集（自包含，不能引用外层变量） ---------------- */
function inPageCollect(payload) {
  const { sels, needles, anti } = payload;

  const visible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    if (Number(cs.opacity) === 0) return false;
    return true;
  };
  const a = (el, n) => el.getAttribute(n) || '';
  const txt = (el, n = 40) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, n);

  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: a(el, 'id'),
    name: a(el, 'name'),
    type: a(el, 'type'),
    jsname: a(el, 'jsname'),
    role: a(el, 'role'),
    'aria-label': a(el, 'aria-label'),
    placeholder: a(el, 'placeholder'),
    autocomplete: a(el, 'autocomplete'),
    text: txt(el),
    visible: visible(el)
  });

  const inputs = [...document.querySelectorAll('input')].map((el) => ({
    type: a(el, 'type') || '(none)',
    name: a(el, 'name'),
    id: a(el, 'id'),
    'aria-label': a(el, 'aria-label'),
    placeholder: a(el, 'placeholder'),
    autocomplete: a(el, 'autocomplete'),
    jsname: a(el, 'jsname'),
    visible: visible(el),
    classSnippet: (a(el, 'class') || '').slice(0, 80)
  }));

  const buttons = [...document.querySelectorAll('button,[role="button"]')].map((el) => ({
    tag: el.tagName.toLowerCase(),
    text: txt(el, 40),
    id: a(el, 'id'),
    jsname: a(el, 'jsname'),
    type: a(el, 'type'),
    'aria-label': a(el, 'aria-label'),
    visible: visible(el)
  }));

  const links = [...document.querySelectorAll('a[href]')]
    .map((el) => ({ href: el.href, text: txt(el, 40), id: a(el, 'id') }))
    .filter((l) => /signin|challenge|family|payments/i.test(l.href));

  const forms = [...document.querySelectorAll('form')].map((el) => ({
    action: el.getAttribute('action') || '',
    id: a(el, 'id'),
    name: a(el, 'name'),
    method: (a(el, 'method') || 'get').toLowerCase()
  }));

  const text = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\u200b/g, '');

  const antiHits = anti.filter((n) => {
    const low = n.toLowerCase();
    return location.href.toLowerCase().includes(low) || text.toLowerCase().includes(low);
  });
  const recaptchaFrames = [...document.querySelectorAll('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"]')].map(
    (f) => f.src || f.title
  );

  // 逐条探测选择器（含 Playwright 的 :has-text() 语义模拟）
  const probe = (sel) => {
    const m = /^(.*?):has-text\("(.*)"\)$/.exec(sel);
    try {
      let els;
      if (m) {
        const base = m[1].trim() || '*';
        const needle = m[2].toLowerCase();
        els = [...document.querySelectorAll(base)].filter((e) =>
          (e.innerText || e.textContent || '').toLowerCase().includes(needle)
        );
      } else {
        els = [...document.querySelectorAll(sel)];
      }
      const vis = els.filter(visible);
      return {
        count: els.length,
        visibleCount: vis.length,
        sample: els.slice(0, 3).map(describe)
      };
    } catch (e) {
      return { count: -1, visibleCount: 0, error: String(e.message || e).slice(0, 160), sample: [] };
    }
  };

  const selResults = {};
  for (const [group, list] of Object.entries(sels)) {
    selResults[group] = list.map((s) => ({ sel: s, ...probe(s) }));
  }

  const lowText = text.toLowerCase();
  const needleResults = {};
  for (const [group, list] of Object.entries(needles)) {
    needleResults[group] = list.map((n) => ({ needle: n, hit: lowText.includes(String(n).toLowerCase()) }));
  }

  return {
    url: location.href,
    title: document.title,
    hasLoginForm: !!document.querySelector('input[type="password"], input[type="email"], input[name="identifier"]'),
    counts: {
      input: inputs.length,
      button: buttons.length,
      link: links.length,
      form: forms.length,
      recaptchaFrame: recaptchaFrames.length
    },
    inputs,
    buttons,
    links,
    forms,
    antiSignals: { hits: antiHits, recaptchaFrames },
    selResults,
    needleResults,
    bodyTextSample: text.slice(0, 8000)
  };
}

/* ---------------- 骨架 HTML（只留 input/button/form/a 的标签与属性） ---------------- */
function inPageSkeleton() {
  const out = [];
  out.push(`<!-- url: ${location.href} -->`);
  out.push(`<!-- title: ${document.title.replace(/-->/g, '')} -->`);
  const nodes = document.querySelectorAll('form,input,button,a[href],[role="button"]');
  let n = 0;
  for (const el of nodes) {
    if (n++ > 1500) break;
    const tag = el.tagName.toLowerCase();
    const attrs = [...el.attributes]
      .map((at) => {
        let v = String(at.value).replace(/\s+/g, ' ').slice(0, 160);
        v = v.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `${at.name}="${v}"`;
      })
      .join(' ');
    out.push(`<${tag}${attrs ? ' ' + attrs : ''}>`);
  }
  return out.join('\n');
}

/* ---------------- 主流程 ---------------- */
const stamp = () => new Date().toISOString();
const tmpProfile = path.join(os.tmpdir(), `gsel-${crypto.randomBytes(6).toString('hex')}`);
fs.mkdirSync(tmpProfile, { recursive: true });
console.log('[tmp-profile]', tmpProfile);

const ctx = await chromium.launchPersistentContext(tmpProfile, {
  channel: 'chrome',
  headless: true,
  args: [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--lang=zh-CN',
    '--window-size=1366,900'
  ],
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  viewport: { width: 1366, height: 900 }
});

const browserVersion = ctx.browser()?.version?.() || 'unknown';
const summary = [];

for (const p of PAGES) {
  const page = await ctx.newPage();
  const rec = { name: p.name, requestedUrl: p.url, at: stamp(), browser: browserVersion, headless: true };
  try {
    await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
    // 等 JS 渲染出控件（最多 8s，不强制）
    await page
      .waitForFunction(
        () => !!document.querySelector('input, [role="button"], button, form') || document.readyState === 'complete',
        null,
        { timeout: 8000 }
      )
      .catch(() => {});
    await page.waitForTimeout(3000);

    const collected = await page.evaluate(inPageCollect, { sels: SEL, needles: NEEDLE, anti: ANTI });
    const frames = page.frames().map((f) => f.url()).filter(Boolean);
    let skeleton = '';
    try {
      skeleton = await page.evaluate(inPageSkeleton);
    } catch (e) {
      skeleton = `<!-- skeleton failed: ${e.message} -->`;
    }
    try {
      rec.screenshot = path.join(OUT, `${p.name}.png`);
      await page.screenshot({ path: rec.screenshot, fullPage: false });
    } catch {
      /* 截图失败不影响 */
    }

    Object.assign(rec, collected, { frames, finalUrl: collected.url, httpOk: true });
    summary.push({ name: p.name, finalUrl: collected.url, title: collected.title, hasLoginForm: collected.hasLoginForm });

    // 骨架截断到 200 KB 内
    const buf = Buffer.from(skeleton, 'utf8');
    const limited = buf.length > 200 * 1024 ? buf.subarray(0, 200 * 1024).toString('utf8') + '\n<!-- TRUNCATED 200KB -->' : skeleton;
    fs.writeFileSync(path.join(OUT, `${p.name}.html`), limited, 'utf8');
    fs.writeFileSync(path.join(OUT, `${p.name}.json`), JSON.stringify(rec, null, 2), 'utf8');
    console.log(`[ok] ${p.name} -> ${collected.url} | title=${JSON.stringify(collected.title)} | inputs=${collected.counts.input} buttons=${collected.counts.button}`);
  } catch (e) {
    rec.error = String(e.message || e);
    summary.push({ name: p.name, error: rec.error });
    fs.writeFileSync(path.join(OUT, `${p.name}.json`), JSON.stringify(rec, null, 2), 'utf8');
    console.log(`[err] ${p.name}: ${rec.error}`);
    try {
      await page.close();
    } catch {
      /* ignore */
    }
    continue;
  }
  await page.close().catch(() => {});
}

fs.writeFileSync(path.join(OUT, '_summary.json'), JSON.stringify({ at: stamp(), browser: browserVersion, headless: true, tmpProfile, pages: summary }, null, 2), 'utf8');
console.log('\n[summary]', JSON.stringify(summary, null, 2));

await ctx.close();
fs.rmSync(tmpProfile, { recursive: true, force: true });
console.log('[cleanup] removed', tmpProfile);
