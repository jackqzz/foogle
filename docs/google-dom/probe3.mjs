/**
 * 第三轮：内联 JS token 清点 + jsname 清单 + 注册流程密码步骤是否可直达（GET only，不填任何东西）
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
  args: ['--no-first-run', '--disable-blink-features=AutomationControlled', '--lang=zh-CN'],
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  viewport: { width: 1366, height: 900 }
});

const res = { at: new Date().toISOString(), inlineScan: null, jsnameInventory: null, signupSteps: [] };

const scanTokens = (hay, tokens) => Object.fromEntries(tokens.map((t) => [t, hay.split(t).length - 1]));

/* 1) 内联 JS / 完整 DOM token 清点 + jsname 清单 */
{
  const page = await ctx.newPage();
  await page.goto('https://accounts.google.com/v3/signin/identifier?hl=zh-CN&flowName=WebLiteSignIn&flowEntry=ServiceLogin', {
    waitUntil: 'load',
    timeout: 60000
  });
  await page.waitForTimeout(2500);
  const tokens = ['passwordNext', 'identifierNext', 'totpNext', 'Passwd', 'totpPin', 'idvPin', '"password"', 'password', 'challenge/pwd', 'challenge/totp', 'V67aGc', 'LgbsSe', 'Njthtb', 'PLP4Pd', 'data-identifier'];
  const data = await page.evaluate((toks) => {
    const full = document.documentElement.outerHTML;
    const inline = [...document.querySelectorAll('script:not([src])')].map((s) => s.textContent || '').join('\n');
    const count = (hay) => Object.fromEntries(toks.map((t) => [t, hay.split(t).length - 1]));
    const jsnames = [...new Set([...document.querySelectorAll('[jsname]')].map((e) => e.getAttribute('jsname')))].sort();
    const ariaLabels = [...new Set([...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')))].slice(0, 40);
    return {
      domBytes: full.length,
      inlineBytes: inline.length,
      inlineScriptCount: document.querySelectorAll('script:not([src])').length,
      extScriptCount: document.querySelectorAll('script[src]').length,
      domCounts: count(full),
      inlineCounts: count(inline),
      jsnames,
      ariaLabels
    };
  }, tokens);
  res.inlineScan = data;
  res.jsnameInventory = { jsnames: data.jsnames, ariaLabels: data.ariaLabels };
  console.log('[inline] domBytes=', data.domBytes, 'inline=', data.inlineBytes, 'extScripts=', data.extScriptCount);
  console.log('[inline] domCounts=', JSON.stringify(data.domCounts));
  console.log('[inline] jsnames=', JSON.stringify(data.jsnames));
  console.log('[inline] ariaLabels=', JSON.stringify(data.ariaLabels));
  await page.close().catch(() => {});
}

/* 2) 注册流程各步骤是否可直达（看当前 Google 密码框的真实属性） */
for (const p of [
  { name: 'signup/name', url: 'https://accounts.google.com/lifecycle/steps/signup/name?flowEntry=SignUp&flowName=GlifWebSignIn&hl=zh-CN' },
  { name: 'signup/password', url: 'https://accounts.google.com/lifecycle/steps/signup/password?flowEntry=SignUp&flowName=GlifWebSignIn&hl=zh-CN' },
  { name: 'signup/username', url: 'https://accounts.google.com/lifecycle/steps/signup/username?flowEntry=SignUp&flowName=GlifWebSignIn&hl=zh-CN' },
  { name: 'v3/challenge/pwd(Glif)', url: 'https://accounts.google.com/v3/signin/challenge/pwd?flowEntry=ServiceLogin&flowName=GlifWebSignIn&hl=zh-CN' }
]) {
  const page = await ctx.newPage();
  try {
    await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const d = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      inputs: [...document.querySelectorAll('input')].map((el) => ({
        type: el.getAttribute('type') || '(none)',
        name: el.getAttribute('name') || '',
        id: el.getAttribute('id') || '',
        jsname: el.getAttribute('jsname') || '',
        'aria-label': el.getAttribute('aria-label') || '',
        visible: el.getBoundingClientRect().width > 0
      })),
      buttons: [...document.querySelectorAll('button,[role="button"]')].map((el) => ({
        text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        id: el.getAttribute('id') || '',
        jsname: el.getAttribute('jsname') || '',
        visible: el.getBoundingClientRect().width > 0
      }))
    }));
    res.signupSteps.push({ probe: p.name, requested: p.url, ...d });
    console.log('[step]', p.name, '->', d.url, '|', d.title, '| inputs=', JSON.stringify(d.inputs.map((i) => i.type + '/' + i.name + '/' + i.id)));
  } catch (e) {
    res.signupSteps.push({ probe: p.name, requested: p.url, error: String(e.message) });
    console.log('[step]', p.name, 'ERR', e.message);
  }
  await page.close().catch(() => {});
}

fs.writeFileSync(path.join(OUT, '_extra2.json'), JSON.stringify(res, null, 2), 'utf8');
await ctx.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('[cleanup]', tmp);
