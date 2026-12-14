#!/usr/bin/env node
/**
 * 关闭支付资料抓包器（2026-12-14）
 * 背景：payments 动作两次 entry_failed / no-confirm——gpt-6.3-astra 版用
 * playwright click + 只观察不点确认，在 SPA 路由跳变 + Verify 门两处全卡死。
 * 本脚本：JS 点入口 → 处理 Verify-it's-you 门（Next + 弹窗密码/TOTP 挑战）→
 * 全程录 batchexecute/POST 载荷 + 导航链 + 帧内可操作元素，为协议化拿 rpcids。
 *
 * 用法（在 ~/foogle 下跑）:
 *   node scripts/capture-payments-close.mjs <email>            # 走完验证门，解剖确认页
 *   node scripts/capture-payments-close.mjs <email> --close    # 连确认也点（真关）
 */
import fs from 'node:fs';
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { verifyContainerAccount } from '../src/google/container-identity.js';
import { totp } from '../src/totp.js';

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

const cap = { popups: [] };
const hookPage = (p, tag) => {
  p.on('request', (req) => {
    const u = req.url(), post = req.postData() || '';
    if (req.method() !== 'POST' && !u.includes('batchexecute')) return;
    capture.requests.push({ t: Date.now(), page: tag, url: u.slice(0, 300), post: post.slice(0, 2000) });
    const rpcid = u.match(/rpcids=([A-Za-z0-9_-]+)/)?.[1];
    if (u.includes('batchexecute') || post.includes('f.req')) {
      log(`REQ${tag ? `[${tag}]` : ''} ${rpcid || ''} ${u.slice(0, 130)}`);
      log(`     post: ${post.slice(0, 400)}`);
    }
  });
  p.on('response', async (res) => {
    const u = res.url();
    if (!u.includes('batchexecute')) return;
    let body = '';
    try { body = (await res.text()).slice(0, 2500); } catch { /* released */ }
    capture.responses.push({ t: Date.now(), page: tag, status: res.status(), url: u.slice(0, 200), body });
    log(`RES${tag ? `[${tag}]` : ''} ${u.match(/rpcids=([A-Za-z0-9_-]+)/)?.[1] || '?'} ${res.status()} body=${body.slice(0, 200)}`);
  });
};

context.on('page', (p) => { cap.popups.push(p); hookPage(p, 'popup'); log(`POPUP 出现: ${p.url().slice(0, 100)}`); });

const page = await context.newPage();
hookPage(page, 'main');
page.on('framenavigated', (f) => {
  capture.navigations.push({ t: Date.now(), frame: f !== page.mainFrame(), url: f.url() });
  log(`NAV${f !== page.mainFrame() ? '(if)' : '   '} → ${f.url().slice(0, 130)}`);
});

const settingsUrl = `https://pay.google.com/gp/w/u/${authuser}/home/settings?hl=en`;
await page.goto(settingsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => log(`goto 异常: ${e.message}`));
await sleep(5000);
log(`落地: ${page.url()}`);

const dumpAll = async (tag) => {
  const out = { url: page.url(), frames: [] };
  for (const fr of page.frames()) {
    const items = await fr.evaluate(() => {
      const vis = (e) => {
        try {
          if (!e.getClientRects().length) return false;
          const s = getComputedStyle(e);
          return s.display !== 'none' && s.visibility !== 'hidden';
        } catch { return false; }
      };
      const out = [];
      for (const el of document.querySelectorAll('a, button, [role="button"], [role="link"], select, input[type="password"], input[name="totpPin"], #totpPin')) {
        const t = (el.textContent || '').trim().slice(0, 80);
        const aria = el.getAttribute('aria-label') || '';
        if (!t && !aria && el.tagName !== 'INPUT') continue;
        out.push({
          tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '',
          text: t, aria: aria.slice(0, 80), href: (el.getAttribute('href') || '').slice(0, 140),
          name: el.getAttribute('name') || '', type: el.getAttribute('type') || '',
          jsname: el.getAttribute('jsname') || '', visible: vis(el)
        });
      }
      return { text: (document.body?.innerText || '').slice(0, 500), items: out };
    }).catch(() => ({ text: '', items: [] }));
    const furl = fr.url();
    out.frames.push({ url: furl.slice(0, 200), text: items.text, items: items.items });
    if (!items.items.length && !items.text) continue;
    log(`[${tag}] 帧 ${furl.slice(0, 100)}`);
    if (items.text) log(`    文本: ${items.text.slice(0, 200).replace(/\n/g, ' | ')}`);
    for (const it of items.items.slice(0, 25)) {
      log(`    ${it.visible ? '👁' : '🚫'} <${it.tag}${it.type ? ` ${it.type}` : ''}> "${(it.text || it.aria || it.name).slice(0, 55)}"${it.href ? ` href=${it.href.slice(0, 70)}` : ''}`);
    }
  }
  capture.dom[tag] = out;
  return out;
};

/* 帧内 JS 点击（playwright click 在 SPA/iframe 路由跳变时抛——本次故障实证） */
const frameClick = async (scope, regexes) => {
  for (const fr of scope.frames()) {
    const hit = await fr.evaluate((res) => {
      const rx = res.map((r) => new RegExp(r, 'i'));
      const el = [...document.querySelectorAll('a, button, [role="button"], [role="link"]')].find((e) => {
        const t = (e.textContent || '').trim();
        return rx.some((r) => r.test(t)) && e.getClientRects().length;
      });
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return (el.textContent || '').trim().slice(0, 60);
    }, regexes.map((r) => r.source)).catch(() => false);
    if (hit) return hit;
  }
  return false;
};

await dumpAll('settings');

const ENTRY = [/^(?:关闭(?:付款|支付)资料|close payments? profile)$/i];
const entryHit = await frameClick(page, ENTRY);
log(`入口 JS click: ${entryHit || '未找到'}`);
capture.clicks.push({ t: Date.now(), target: 'entry', result: entryHit });
await sleep(4000);
await dumpAll('after-entry');

/* ── Verify-it's-you 门：Next → 弹窗挑战（密码+TOTP）──────────── */
const verifyVisible = await page.evaluate(() =>
  /verify it.?s you|verify your identity/i.test(document.body?.innerText || ''));
log(`Verify 门出现: ${verifyVisible}`);

if (verifyVisible) {
  const nextHit = await frameClick(page, [/^next$/i, /^下一/i]);
  log(`Verify Next: ${nextHit || '未找到'}`);
  capture.clicks.push({ t: Date.now(), target: 'verify-next', result: nextHit });
}

/* 弹窗挑战处理 + 主窗观察，60s 窗口 */
const deadline = Date.now() + 90000;
let verified = false, dumped = false;
while (Date.now() < deadline) {
  await sleep(2000);
  /* 弹窗挑战循环 */
  for (const p of cap.popups) {
    if (p.isClosed()) continue;
    const st = await p.evaluate(() => {
      const vis = (e) => e.getClientRects().length > 0;
      const pwd = [...document.querySelectorAll('input[type="password"]:not([aria-hidden="true"])')].find(vis);
      const otp = [...document.querySelectorAll('input[name="totpPin"],#totpPin')].find(vis);
      const nxt = [...document.querySelectorAll('#passwordNext,#totpNext,button')].find((b) => vis(b) && /next|下一|verify|验证|continue|继续/i.test(b.textContent || ''));
      const err = [...document.querySelectorAll('[role="alert"],.o6cuMc')].map((e) => (e.textContent || '').trim()).filter(Boolean).slice(0, 2);
      return { url: location.href, pwd: !!pwd, otp: !!otp, next: !!nxt, err };
    }).catch(() => null);
    if (!st) continue;
    if (st.pwd && acc.password) {
      log(`[popup] 填密码 (${st.url.slice(0, 80)})`);
      await p.fill('input[type="password"]:not([aria-hidden="true"])', acc.password).catch((e) => log(`  fill pwd: ${e.message.slice(0, 60)}`));
      const n = await frameClick(p, [/^next$/i, /^下一/i, /^verify$/i, /^验证$/i]);
      log(`[popup] 密码 Next: ${n || '未点'}`);
      capture.clicks.push({ t: Date.now(), target: 'popup-pwd-next', result: n });
    } else if (st.otp && acc.totp) {
      const code = totp(acc.totp);
      log(`[popup] 填 TOTP (${st.url.slice(0, 80)})`);
      await p.fill('input[name="totpPin"],#totpPin', code).catch((e) => log(`  fill otp: ${e.message.slice(0, 60)}`));
      const n = await frameClick(p, [/^next$/i, /^下一/i, /^verify$/i, /^验证$/i]);
      log(`[popup] TOTP Next: ${n || '未点'}`);
      capture.clicks.push({ t: Date.now(), target: 'popup-totp-next', result: n });
    } else {
      log(`[popup] 待处理: ${st.url.slice(0, 100)} pwd=${st.pwd} otp=${st.otp} err=${JSON.stringify(st.err)}`);
    }
  }
  /* 主窗 Verify 门还在不在 */
  const stillVerify = await page.evaluate(() =>
    /verify it.?s you|verify your identity/i.test(document.body?.innerText || '')).catch(() => true);
  if (verifyVisible && !stillVerify && !verified) {
    verified = true;
    log('Verify 门已通过');
    await sleep(3000);
    await dumpAll('post-verify');
  }
  if (!verifyVisible && !dumped) {
    dumped = true;
    await dumpAll('post-entry');
  }
  /* 收敛：复核设置页是否已无关闭入口 */
  const closed = await page.evaluate(async (au) => {
    try {
      const h = await (await fetch(`/gp/w/u/${au}/home/settings?hl=en`, { credentials: 'include' })).text();
      return !/close payments? profile/i.test(h);
    } catch { return -1; }
  }, authuser).catch(() => -1);
  if (closed === true) { log('收敛: 设置页已无关闭入口——资料已关'); break; }
}

await dumpAll('final');

if (doClose) {
  /* 关闭确认流：只认 wipeout 帧内的确认 div（主设置帧入口链接同名——
     不锁帧会反复回点入口，实证 15 次空点）。wipeout 帧里先点 Close/确认 */
  const dl2 = Date.now() + 60000;
  let probed = false;
  while (Date.now() < dl2) {
    const wipe = page.frames().find((f) => /\/wipeout/.test(f.url() || ''));
    if (wipe && !probed) {
      probed = true;
      const info = await wipe.evaluate(() =>
        [...document.querySelectorAll('[role="button"],button,[jsaction],a')]
          .filter((e) => e.getClientRects().length)
          .map((e) => ({
            tag: e.tagName, role: e.getAttribute('role'), jsa: (e.getAttribute('jsaction') || '').slice(0, 60),
            dis: e.getAttribute('aria-disabled'), cls: String(e.className).slice(0, 60),
            text: (e.textContent || '').trim().slice(0, 50), outer: e.outerHTML.slice(0, 350)
          })));
      log(`wipeout 按钮解剖: ${JSON.stringify(info, null, 1)}`);
      capture.dom.wipeoutButtons = info;
      /* 端点解剖：form/action/rpcids/内嵌脚本——按钮死时的协议化入口 */
      const scan = await wipe.evaluate(() => ({
        ready: document.readyState,
        forms: [...document.querySelectorAll('form')].map((f) => ({ action: f.action, method: f.method })),
        rpcids: [...new Set([...document.documentElement.outerHTML.matchAll(/rpcids[="']+([A-Za-z0-9_-]{4,12})/g)].map((m) => m[1]))],
        batchPaths: [...new Set([...document.documentElement.outerHTML.matchAll(/(\/[A-Za-z_0-9]+\/data\/batchexecute)/g)].map((m) => m[1]))],
        dataAttrs: [...document.querySelectorAll('[data-start-event-id],[data-action],[data-wipeout]')].map((e) => ({
          t: (e.textContent || '').trim().slice(0, 30), sei: e.getAttribute('data-start-event-id'), da: e.getAttribute('data-action')
        })).slice(0, 10),
        jsl: typeof window.jsl, readyState: document.readyState,
        scriptSrcs: [...document.scripts].map((s) => s.src).filter(Boolean).slice(0, 8),
        wizBoot: Object.keys(window).filter((k) => /wiz|jsl|AF_|b3/i.test(k)).slice(0, 15)
      }));
      log(`wipeout 端点解剖: ${JSON.stringify(scan)}`);
      capture.dom.wipeoutScan = scan;
    }
    let hit = false;
    if (wipe) {
      /* 点击法轮转：real-click 能「resolve」不代表生效（wipeout 无 jsl 实证），
         每轮换一种——真点击 / Enter / Space / 合成 JS 点击，观察哪次出 mutation */
      const btn = wipe.locator('[role="button"]:has-text("Close payments profile"), button:has-text("Close payments profile"), div:has-text("Close payments profile")').first();
      const mod = Math.floor((dl2 - Date.now()) / 6000) % 4;
      if (mod === 0) hit = await btn.click({ timeout: 2500 }).then(() => 'real-click').catch(() => false);
      else if (mod === 1) hit = await btn.press('Enter').then(() => 'kbd-enter').catch(() => false);
      else if (mod === 2) hit = await btn.press(' ').then(() => 'kbd-space').catch(() => false);
      else hit = await wipe.evaluate(() => {
        const vis = (e) => {
          try {
            if (!e.getClientRects().length) return false;
            const s = getComputedStyle(e);
            return s.display !== 'none' && s.visibility !== 'hidden';
          } catch { return false; }
        };
        /* 终确认优先：Close payments profile；其次 Close/Confirm/Continue——排除 Cancel/Dismiss */
        const cand = [...document.querySelectorAll('div[role="button"],button,a,[role="button"]')]
          .filter((e) => vis(e))
          .map((e) => ({ el: e, t: (e.textContent || '').trim(), dis: e.getAttribute('aria-disabled'), cls: e.className }))
          .filter((c) => /close payments? profile|关闭(?:付款|支付)?资料/i.test(c.t)
            || /^(close|confirm|continue|关闭|确认|继续)$/i.test(c.t));
        const pick = cand.find((c) => /close payments? profile|关闭(?:付款|支付)?资料/i.test(c.t))
          || cand.find((c) => !/cancel|dismiss|取消|返回/i.test(c.t));
        if (!pick) return false;
        if (pick.dis === 'true') return `disabled:${pick.t.slice(0, 30)}`;
        pick.el.scrollIntoView({ block: 'center' });
        pick.el.click();
        return `js:${pick.t.slice(0, 40)}|cls:${String(pick.cls).slice(0, 60)}`;
      }).catch(() => false);
    }
    if (hit) { log(`wipeout 帧点击: ${hit}`); capture.clicks.push({ t: Date.now(), target: 'wipeout-confirm', result: hit }); }
    else {
      /* wipeout 帧尚未出现/无按钮 → 主帧里点 Close 类步骤按钮（不进设置页入口） */
      const alt = await frameClick(page, [/^(?:close|confirm|continue|下一步|继续)$/i]);
      if (alt) log(`主帧辅助点击: ${alt}`);
    }
    await sleep(2500);
    const closed = await page.evaluate(async (au) => {
      try {
        const h = await (await fetch(`/gp/w/u/${au}/home/settings?hl=en`, { credentials: 'include' })).text();
        return !/close payments? profile/i.test(h);
      } catch { return -1; }
    }, authuser).catch(() => -1);
    if (closed === true) { log('收敛: 资料已关闭'); break; }
  }
  await dumpAll('closed-final');
}

const out = `/tmp/payments-capture-${email.replace(/[^a-z0-9]/g, '_')}.json`;
fs.writeFileSync(out, JSON.stringify(capture, null, 1));
log(`抓包落盘: ${out} (req=${capture.requests.length} res=${capture.responses.length} nav=${capture.navigations.length} popups=${cap.popups.length})`);
await page.close().catch(() => {});
browser.close();
process.exit(0);
