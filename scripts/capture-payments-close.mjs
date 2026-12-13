#!/usr/bin/env node
/**
 * 关闭支付资料抓包器（2026-12-14）
 * 背景：payments 动作两次 entry_failed / no-confirm——gpt-6.3-astra 版用
 * playwright click + 只观察不点确认，在 SPA 路由 + 手动确认两段上全卡死。
 * 本脚本全程录 batchexecute/POST 请求载荷 + 导航链 + DOM 可操作元素，
 * JS 驱动走完整个关闭流程，为协议化（batchexecute RPC）拿 rpcids+载荷模板。
 *
 * 用法（在 ~/foogle 下跑）:
 *   node scripts/capture-payments-close.mjs <email>            # 只到 review 页解剖
 *   node scripts/capture-payments-close.mjs <email> --close    # 真走完关闭
 */
import fs from 'node:fs';
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { verifyContainerAccount } from '../src/google/container-identity.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const doClose = process.argv.includes('--close');
if (!email) { console.error('用法: node scripts/capture-payments-close.mjs <email> [--close]'); process.exit(1); }
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const capture = { requests: [], responses: [], navigations: [], clicks: [], dom: {} };

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`库内无此账号: ${email}`); process.exit(1); }
const pool = acc.poolContainerId ? getPoolContainer(acc.poolContainerId) : null;
const dirId = pool?.dirId || acc.adsProfileId;
if (!dirId) { console.error(`账号无容器/环境: ${email}`); process.exit(1); }
log(`目标 ${email} → env ${dirId} (${pool ? '池容器' : '独立窗'})`);

let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) {
  log('窗口未在跑，拉起...');
  const started = await adsStartBrowser(dirId, {});
  endpoint = started.cdpEndpoint;
  await adsWaitCdp(endpoint, { timeoutMs: 30000 });
}
log(`CDP: ${endpoint}`);

const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
if (!context) { console.error('connectOverCDP 无 context'); process.exit(1); }

let authuser = 0;
if (pool) {
  const proof = await verifyContainerAccount(context, email).catch(() => null);
  authuser = Number.isSafeInteger(proof?.authuser) ? proof.authuser : 0;
}
log(`authuser=${authuser}`);

const page = await context.newPage();
const recordReq = (req) => {
  const u = req.url();
  if (!/batchexecute|\/data\/|\.js\?/i.test(u) || u.includes('batchexecute')) {
    const post = req.postData() || '';
    if (req.method() === 'POST' || u.includes('batchexecute')) {
      const entry = { t: Date.now(), method: req.method(), url: u.slice(0, 300), post: post.slice(0, 2000) };
      capture.requests.push(entry);
      if (u.includes('batchexecute')) {
        const rpcid = u.match(/rpcids=([A-Za-z0-9_-]+)/)?.[1] || '?';
        log(`REQ  ${rpcid} ${u.slice(0, 140)}`);
        log(`     post: ${post.slice(0, 500)}`);
      }
    }
  }
};
page.on('framenavigated', (f) => {
  capture.navigations.push({ t: Date.now(), frame: f !== page.mainFrame(), url: f.url() });
  log(`NAV${f !== page.mainFrame() ? '(iframe)' : '    '} → ${f.url().slice(0, 140)}`);
});
page.on('request', recordReq);
page.on('response', async (res) => {
  const u = res.url();
  if (!u.includes('batchexecute')) return;
  let body = '';
  try { body = (await res.text()).slice(0, 3000); } catch { /* 已释放 */ }
  const rpcid = u.match(/rpcids=([A-Za-z0-9_-]+)/)?.[1] || '?';
  capture.responses.push({ t: Date.now(), status: res.status(), url: u.slice(0, 300), body });
  log(`RES  ${rpcid} ${res.status()} body=${body.slice(0, 240)}`);
});

const settingsUrl = `https://pay.google.com/gp/w/u/${authuser}/home/settings?hl=en`;
await page.goto(settingsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => log(`goto 异常: ${e.message}`));
await sleep(5000);
log(`落地: ${page.url()}`);

const dumpAffordances = async (tag) => {
  const items = await page.evaluate(() => {
    const vis = (e) => {
      try {
        if (!e.getClientRects().length) return false;
        const s = getComputedStyle(e);
        return s.display !== 'none' && s.visibility !== 'hidden';
      } catch { return false; }
    };
    const out = [];
    for (const el of document.querySelectorAll('a, button, [role="button"], [role="link"], [role="radio"], select, [jsaction]')) {
      const t = (el.textContent || '').trim().slice(0, 80);
      const aria = el.getAttribute('aria-label') || '';
      if (!t && !aria) continue;
      out.push({
        tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '',
        text: t, aria: aria.slice(0, 80), href: (el.getAttribute('href') || '').slice(0, 160),
        jsname: el.getAttribute('jsname') || '', visible: vis(el)
      });
    }
    return out;
  }).catch(() => []);
  capture.dom[tag] = { url: page.url(), items };
  log(`[${tag}] ${page.url().slice(0, 100)} — 可操作 ${items.length}:`);
  for (const it of items) {
    log(`  ${it.visible ? '👁' : '🚫'} <${it.tag}${it.role ? ` ${it.role}` : ''}> "${(it.text || it.aria).slice(0, 55)}"${it.href ? ` href=${it.href.slice(0, 80)}` : ''}${it.jsname ? ` js=${it.jsname}` : ''}`);
  }
  return items;
};

await dumpAffordances('settings');

/* JS 点入口——playwright click 在 SPA 路由跳变时会抛超时（本次故障实证） */
const ENTRY = /^(?:关闭(?:付款|支付)资料|close payments? profile)$/i;
const entryClicked = await page.evaluate((re) => {
  const rx = new RegExp(re, 'i');
  const el = [...document.querySelectorAll('a, [role="link"], button')].find((e) => {
    const t = (e.textContent || '').trim();
    return rx.test(t) && e.getClientRects().length;
  });
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.click();
  return (el.textContent || '').trim().slice(0, 60);
}, ENTRY.source);
log(`入口 JS click: ${entryClicked || '未找到'}`);
capture.clicks.push({ t: Date.now(), target: 'entry', result: entryClicked });
await sleep(4000);
await dumpAffordances('after-entry');

if (doClose) {
  /* 确认页驱动：90s 观察窗，见到「Continue/Close payments profile」类按钮就 JS 点，
     全程录 mutation 请求；收敛=设置页 readSettings 复核 closed */
  const deadline = Date.now() + 90000;
  let lastUrl = '';
  while (Date.now() < deadline) {
    await sleep(2000);
    const state = await page.evaluate(() => {
      const vis = (e) => {
        try {
          if (!e.getClientRects().length) return false;
          const s = getComputedStyle(e);
          return s.display !== 'none' && s.visibility !== 'hidden';
        } catch { return false; }
      };
      const btns = [...document.querySelectorAll('button, [role="button"], a[role="button"], select')]
        .filter(vis)
        .map((b) => ({ tag: b.tagName.toLowerCase(), text: (b.textContent || '').trim().slice(0, 60) }))
        .filter((b) => b.text);
      const selects = [...document.querySelectorAll('select')].filter(vis).length;
      return { url: location.href, title: document.title, selects, btns: btns.slice(0, 20) };
    }).catch(() => ({ btns: [] }));
    if (state.url !== lastUrl) { lastUrl = state.url; log(`[观察] ${state.url?.slice(0, 110)}`); }
    log(`  按钮: ${JSON.stringify((state.btns || []).map((b) => `${b.tag}:${b.text}`).slice(0, 10))} selects=${state.selects}`);
    /* select 先选第一个非 placeholder 选项（理由下拉） */
    if (state.selects) {
      const picked = await page.evaluate(() => {
        const s = [...document.querySelectorAll('select')].find((x) => x.getClientRects().length);
        if (!s || s.selectedIndex > 0) return false;
        for (let i = 1; i < s.options.length; i++) {
          if (s.options[i].value && !s.options[i].disabled) {
            s.selectedIndex = i;
            s.dispatchEvent(new Event('change', { bubbles: true }));
            return s.options[i].text;
          }
        }
        return false;
      }).catch(() => false);
      if (picked) log(`  → 下拉选了 "${String(picked).slice(0, 40)}"`);
    }
    /* 确认/继续按钮：close|confirm|continue|done|关闭|确认|继续，排除 cancel/dismiss/back */
    const conf = (state.btns || []).find((b) => /close payments? profile|close profile|confirm|continue|done|关闭|确认|继续/i.test(b.text)
      && !/cancel|dismiss|back|取消|返回|help|learn/i.test(b.text));
    if (conf) {
      const clicked = await page.evaluate((text) => {
        const el = [...document.querySelectorAll('button, [role="button"]')]
          .find((b) => (b.textContent || '').trim().slice(0, 60) === text && b.getClientRects().length);
        if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return 'disabled';
        el.click();
        return true;
      }, conf.text).catch(() => false);
      log(`  → JS click "${conf.text}" = ${clicked}`);
      capture.clicks.push({ t: Date.now(), target: conf.text, result: clicked });
    }
    /* 收敛探测：fetch 设置页看 close 入口是否消失 */
    const closed = await page.evaluate(async (au) => {
      try {
        const h = await (await fetch(`/gp/w/u/${au}/home/settings?hl=en`, { credentials: 'include' })).text();
        return !/close payments? profile|Close payments/i.test(h.replace(/&quot;|&#39;/g, "'"));
      } catch { return -1; }
    }, authuser).catch(() => -1);
    if (closed === true) { log('收敛: 设置页已无关闭入口——资料已关'); break; }
  }
  await dumpAffordances('final');
}

const out = `/tmp/payments-capture-${email.replace(/[^a-z0-9]/g, '_')}.json`;
fs.writeFileSync(out, JSON.stringify(capture, null, 1));
log(`抓包落盘: ${out} (req=${capture.requests.length} res=${capture.responses.length} nav=${capture.navigations.length})`);
await page.close().catch(() => {});
browser.close();
process.exit(0);
