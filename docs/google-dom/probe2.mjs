/**
 * 补充证据：family 真实入口 + 未登录直达 challenge 页的跳转形态 + 页面自身 JS 里的静态字符串旁证
 * 只做 GET，不登录、不提交任何凭据。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';

const OUT = path.resolve('docs/google-dom');
const tmp = path.join(os.tmpdir(), `gsel-${crypto.randomBytes(6).toString('hex')}`);
fs.mkdirSync(tmp, { recursive: true });
console.log('[tmp]', tmp);

const ctx = await chromium.launchPersistentContext(tmp, {
  channel: 'chrome',
  headless: true,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--lang=zh-CN'],
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  viewport: { width: 1366, height: 900 }
});
const req = ctx.request;

const light = () =>
  // eslint-disable-next-line no-undef
  ({
    url: location.href,
    title: document.title,
    inputs: [...document.querySelectorAll('input')].map((el) => ({
      type: el.getAttribute('type') || '(none)',
      name: el.getAttribute('name') || '',
      id: el.getAttribute('id') || '',
      jsname: el.getAttribute('jsname') || '',
      'aria-label': el.getAttribute('aria-label') || '',
      visible: (() => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      })()
    })),
    buttons: [...document.querySelectorAll('button,[role="button"]')].map((el) => ({
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      id: el.getAttribute('id') || '',
      jsname: el.getAttribute('jsname') || '',
      visible: el.getBoundingClientRect().width > 0
    })),
    links: [...document.querySelectorAll('a[href]')]
      .map((el) => ({ href: el.href, text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40) }))
      .filter((l) => /signin|challenge|family|payments|ServiceLogin/i.test(l.href)),
    forms: [...document.querySelectorAll('form')].map((el) => ({ action: el.getAttribute('action') || '', method: (el.getAttribute('method') || 'get').toLowerCase() })),
    bodySnippet: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 500)
  });

const skeleton = () => {
  const out = [`<!-- url: ${location.href} -->`, `<!-- title: ${document.title} -->`];
  let n = 0;
  for (const el of document.querySelectorAll('form,input,button,a[href],[role="button"]')) {
    if (n++ > 1200) break;
    const attrs = [...el.attributes]
      .map((a) => `${a.name}="${String(a.value).replace(/\s+/g, ' ').slice(0, 160).replace(/"/g, '&quot;')}"`)
      .join(' ');
    out.push(`<${el.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''}>`);
  }
  return out.join('\n');
};

const extra = { at: new Date().toISOString(), familyRoot: null, unauthChallenge: [], jsTokenScan: null };

/* ---- 1) family 真实入口 ---- */
{
  const page = await ctx.newPage();
  try {
    await page.goto('https://families.google.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(3500);
    const d = await page.evaluate(light);
    extra.familyRoot = d;
    fs.writeFileSync(path.join(OUT, 'family-root.json'), JSON.stringify({ name: 'family-root', requestedUrl: 'https://families.google.com/', ...d }, null, 2), 'utf8');
    fs.writeFileSync(path.join(OUT, 'family-root.html'), (await page.evaluate(skeleton)).slice(0, 200 * 1024), 'utf8');
    await page.screenshot({ path: path.join(OUT, 'family-root.png') }).catch(() => {});
    console.log('[family-root]', d.url, '|', d.title);
  } catch (e) {
    extra.familyRoot = { error: String(e.message) };
    console.log('[family-root] ERR', e.message);
  }
  await page.close().catch(() => {});
}

/* ---- 2) 未登录直达 challenge / accountchooser，记录跳转形态 ---- */
for (const p of [
  { name: 'challenge/pwd', url: 'https://accounts.google.com/v3/signin/challenge/pwd?flowName=WebLiteSignIn&flowEntry=ServiceLogin&hl=zh-CN' },
  { name: 'challenge/totp', url: 'https://accounts.google.com/v3/signin/challenge/totp?flowName=WebLiteSignIn&flowEntry=ServiceLogin&hl=zh-CN' },
  { name: 'accountchooser', url: 'https://accounts.google.com/v3/signin/accountchooser?flowName=WebLiteSignIn&flowEntry=ServiceLogin&hl=zh-CN' },
  { name: 'signup', url: 'https://accounts.google.com/lifecycle/flows/signup?flowEntry=SignUp&flowName=GlifWebSignIn&hl=zh-CN' }
]) {
  const page = await ctx.newPage();
  try {
    await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const d = await page.evaluate(light);
    extra.unauthChallenge.push({ probe: p.name, requested: p.url, ...d });
    console.log('[probe]', p.name, '->', d.url, '|', d.title, '| inputs=', d.inputs.length, '| hasPasswordInput=', d.inputs.some((i) => i.type === 'password'));
  } catch (e) {
    extra.unauthChallenge.push({ probe: p.name, requested: p.url, error: String(e.message) });
    console.log('[probe]', p.name, 'ERR', e.message);
  }
  await page.close().catch(() => {});
}

/* ---- 3) 页面自身 JS 的静态字符串旁证（密码页/TOTP 页控件的 id/name 是否还存在于前端代码） ---- */
{
  const page = await ctx.newPage();
  try {
    const idUrl = 'https://accounts.google.com/v3/signin/identifier?hl=zh-CN&flowName=WebLiteSignIn&flowEntry=ServiceLogin';
    await page.goto(idUrl, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(2000);
    const scripts = await page.evaluate(() =>
      [...document.querySelectorAll('script[src]')].map((s) => s.src).filter((u) => u.startsWith('https://accounts.google.com/'))
    );
    const tokens = [
      'passwordNext',
      'identifierNext',
      'totpNext',
      'id="password"',
      'name=\\"Passwd\\"',
      'Passwd',
      'totpPin',
      'idvPin',
      'V67aGc',
      'PLP4Pd',
      'data-identifier',
      'LgbsSe',
      'Njthtb',
      'challenge/pwd',
      'challenge/totp',
      'WebLiteSignIn'
    ];
    const perFile = [];
    const totals = Object.fromEntries(tokens.map((t) => [t, 0]));
    for (const src of scripts.slice(0, 12)) {
      try {
        const res = await req.get(src, { timeout: 30000 });
        if (!res.ok()) {
          perFile.push({ src, status: res.status(), skipped: true });
          continue;
        }
        const body = await res.text();
        const counts = {};
        for (const t of tokens) {
          const needle = t.replace(/\\\\/g, '\\');
          const c = body.split(needle).length - 1;
          counts[t] = c;
          totals[t] += c;
        }
        perFile.push({ src, status: res.status(), bytes: body.length, counts });
      } catch (e) {
        perFile.push({ src, error: String(e.message).slice(0, 120) });
      }
    }
    // 原始 HTML 也扫一遍
    const htmlRes = await req.get(idUrl, { timeout: 30000 });
    const htmlBody = htmlRes.ok() ? await htmlRes.text() : '';
    const htmlCounts = {};
    for (const t of tokens) {
      const needle = t.replace(/\\\\/g, '\\');
      htmlCounts[t] = htmlBody.split(needle).length - 1;
    }
    extra.jsTokenScan = { idUrl, scriptCount: scripts.length, scripts: perFile, totals, htmlCounts, htmlBytes: htmlBody.length };
    console.log('[js-scan] scripts=', scripts.length, 'totals=', JSON.stringify(totals));
    console.log('[js-scan] html=', JSON.stringify(htmlCounts));
  } catch (e) {
    extra.jsTokenScan = { error: String(e.message) };
    console.log('[js-scan] ERR', e.message);
  }
  await page.close().catch(() => {});
}

fs.writeFileSync(path.join(OUT, '_extra.json'), JSON.stringify(extra, null, 2), 'utf8');
await ctx.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('[cleanup]', tmp);
