#!/usr/bin/env node
/**
 * 家庭接受邀请抓包器（2026-12-11）
 * 背景：SZ903d 协议接受与 UI 兜底全失效。本脚本在子号池容器里开独立 tab，
 * 走 pendinginvitations → inspect 解剖页面结构；--accept 真点接受按钮，
 * 全程录 batchexecute 请求/响应 + 导航链，产物落 /tmp/accept-capture-<email>.json。
 *
 * 用法（在 ~/foogle 下跑）:
 *   node scripts/capture-family-accept.mjs <childEmail>            # 只解剖不点击
 *   node scripts/capture-family-accept.mjs <childEmail> --accept   # 真点接受
 */
import fs from 'node:fs';
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { verifyContainerAccount } from '../src/google/container-identity.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const doAccept = process.argv.includes('--accept');
if (!email) {
  console.error('用法: node scripts/capture-family-accept.mjs <childEmail> [--accept]');
  process.exit(1);
}
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const capture = { requests: [], responses: [], navigations: [], clicks: [], dom: {}, fetchScan: {} };

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`库内无此账号: ${email}`); process.exit(1); }
const pool = acc.poolContainerId ? getPoolContainer(acc.poolContainerId) : null;
if (!pool?.dirId) { console.error(`账号无池容器: ${email} pool=${acc.poolContainerId}`); process.exit(1); }
log(`目标 ${email} → 池容器 ${pool.id} dirId=${pool.dirId}`);

let endpoint = await adsActiveEndpoint(pool.dirId);
if (!endpoint) {
  log('窗口未在跑，拉起...');
  const started = await adsStartBrowser(pool.dirId, {});
  endpoint = started.cdpEndpoint;
  await adsWaitCdp(endpoint, { timeoutMs: 30000 });
}
log(`CDP: ${endpoint}`);

const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
if (!context) { console.error('connectOverCDP 无 context'); process.exit(1); }

// ── 槽位取证 ──────────────────────────────────────────────
const proof = await verifyContainerAccount(context, email).catch((e) => ({ error: String(e.message || e) }));
log(`verifyContainerAccount: ${JSON.stringify(proof).slice(0, 200)}`);
const authuser = Number.isSafeInteger(proof?.authuser) ? proof.authuser : 0;
log(`authuser=${authuser}`);

// ── 开 tab + 挂抓包 ───────────────────────────────────────
const page = await context.newPage();
page.on('framenavigated', (f) => {
  if (f === page.mainFrame()) {
    capture.navigations.push({ t: Date.now(), url: f.url() });
    log(`NAV → ${f.url().slice(0, 140)}`);
  }
});
page.on('request', (req) => {
  const u = req.url();
  if (u.includes('batchexecute')) {
    const entry = { t: Date.now(), method: req.method(), url: u, post: req.postData() || '' };
    capture.requests.push(entry);
    log(`REQ  ${req.method()} ${u.slice(0, 160)}`);
    log(`     post: ${(entry.post || '(none)').slice(0, 400)}`);
  }
});
page.on('response', async (res) => {
  const u = res.url();
  if (u.includes('batchexecute')) {
    let body = '';
    try { body = (await res.text()).slice(0, 3000); } catch { /* 已释放 */ }
    capture.responses.push({ t: Date.now(), status: res.status(), url: u, body });
    log(`RES  ${res.status()} ${u.slice(0, 140)}`);
    log(`     body: ${body.slice(0, 300)}`);
  }
});

const pendingUrl = `https://myaccount.google.com/u/${authuser}/family/pendinginvitations?hl=en`;
await page.goto(pendingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => log(`goto 异常: ${e.message}`));
await sleep(4000);

// ── inspect：页面文本 + 可操作元素 + SSR 静态扫描 ─────────
capture.dom.url = page.url();
capture.dom.title = await page.title().catch(() => '');
capture.dom.bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 2000)).catch(() => '');
log(`页面: ${capture.dom.title} | ${capture.dom.bodyText.length} chars`);
log(`bodyText 预览: ${capture.dom.bodyText.slice(0, 300).replace(/\n/g, ' | ')}`);

capture.dom.affordances = await page.evaluate(() => {
  const vis = (e) => {
    try {
      if (!e.getClientRects().length) return false;
      const s = getComputedStyle(e);
      return s.display !== 'none' && s.visibility !== 'hidden';
    } catch { return false; }
  };
  const out = [];
  document.querySelectorAll('a, button, [role="button"], [role="link"], [jsaction]').forEach((el) => {
    const t = (el.textContent || '').trim().slice(0, 80);
    const href = el.getAttribute('href') || '';
    const aria = el.getAttribute('aria-label') || '';
    if (!t && !aria) return;
    out.push({
      tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '',
      text: t, aria: aria.slice(0, 80), href: href.slice(0, 200), visible: vis(el)
    });
  });
  return out;
});
log(`可操作元素 ${capture.dom.affordances.length} 个:`);
for (const a of capture.dom.affordances) {
  log(`  ${a.visible ? '👁' : '🚫'} <${a.tag}${a.role ? ` role=${a.role}` : ''}> "${(a.text || a.aria).slice(0, 50)}" ${a.href ? `href=${a.href.slice(0, 100)}` : ''}`);
}

/* SSR 静态扫描：看现有 promo 正则对真实 HTML 还有没有效 */
capture.fetchScan = await page.evaluate(async (au) => {
  const decode = (h) => h
    .replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=')
    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const u = `https://myaccount.google.com/u/${au}/family/pendinginvitations?hl=en`;
  const raw = await (await fetch(u, { credentials: 'include' })).text();
  const dec = decode(raw);
  const promoRaw = raw.match(/families\.google\.com\/join\/promo\/t\/([A-Za-z0-9_-]+)/)?.[1] || '';
  const promoDec = dec.match(/families\.google\.com\/join\/promo\/t\/([A-Za-z0-9_-]+)/)?.[1] || '';
  const encoded = raw.match(/families\.google\.com&#47;join&#47;promo&#47;t&#47;([A-Za-z0-9_-]+)/)?.[1] || '';
  /* 现行实现先 decode 再 match——promoDec 是真实生效路径。另看 invitation 锚点与其它 join 形状 */
  const memberAnchors = [...raw.matchAll(/family\/member\/[gi]\/(-?\d+)/g)].map((m) => m[1]);
  const joinLinks = [...dec.matchAll(/(families\.google\.com\/[^"'<\s]{5,120}|family\/join\/[^"'<\s]{5,80})/g)].map((m) => m[1]).slice(0, 10);
  const at = raw.match(/"SNlM0e":"([^"]+)"/)?.[1] || '';
  const fSid = raw.match(/"FdrFJe":"([^"]+)"/)?.[1] || '';
  const bl = raw.match(/"cfb2h":"([^"]+)"/)?.[1] || '';
  /* batchexecute rpcid 线索：SSR 里内嵌的 rpcid 字符串 */
  const rpcids = [...new Set([...raw.matchAll(/"(?:rpcids|[a-zA-Z0-9_-]{5,7}\/batch)"?/g)].map((m) => m[0]))].slice(0, 20);
  const snip = (() => {
    const i = dec.indexOf('join');
    return i >= 0 ? dec.slice(Math.max(0, i - 300), i + 400) : dec.slice(0, 500);
  })();
  return { len: raw.length, promoRaw, promoDec, encoded, memberAnchors, joinLinks, hasAt: Boolean(at), fSid: Boolean(fSid), bl, rpcids, snip };
}, authuser);
log(`SSR 扫描: len=${capture.fetchScan.len} promoRaw=${capture.fetchScan.promoRaw || '∅'} promoDec=${capture.fetchScan.promoDec || '∅'} encoded=${capture.fetchScan.encoded || '∅'}`);
log(`  memberAnchors=${JSON.stringify(capture.fetchScan.memberAnchors)} joinLinks=${JSON.stringify(capture.fetchScan.joinLinks)}`);
log(`  join 上下文: ${(capture.fetchScan.snip || '').slice(0, 400).replace(/\s+/g, ' ')}`);

// ── accept：按真实点击走，录链路 ──────────────────────────
if (doAccept) {
  /* 精准靶向：真 Join = href 含 join/promo 的 <a>，--idx=N 选第 N 条（默认 0） */
  const idxArg = process.argv.find((a) => a.startsWith('--idx='));
  const idx = idxArg ? Number(idxArg.split('=')[1]) || 0 : 0;
  const target = capture.dom.affordances.filter((a) => a.visible && /join\/promo/.test(a.href))[idx];
  if (!target) {
    log('!! 没有 join/promo 链接——DOM dump 在 json 里自己看');
  } else {
    log(`点击目标#${idx}: <${target.tag}> "${target.text}" ${target.href}`);
    try {
      await page.locator('a[href*="join/promo"]').nth(idx).click({ timeout: 5000 });
      capture.clicks.push({ t: Date.now(), target, clicked: 'locator' });
      log('locator.click 已点');
    } catch (e) {
      /* click 实际已完成但导航 waitForNavigation 超时会抛——若已在跳转就当成功 */
      log(`locator.click 异常(${String(e.message).slice(0, 80)})——若页面已在导航则属正常`);
      try {
        const clicked = await page.evaluate((i) => {
          const el = [...document.querySelectorAll('a[href*="join/promo"]')][i];
          if (!el) return false;
          el.scrollIntoView({ block: 'center' });
          el.click();
          return true;
        }, idx).catch(() => 'nav');
        log(`JS click=${clicked}`);
      } catch { log('页面导航中，跳过补点'); }
    }

    /* 60s 观察窗：落页后找确认按钮连点；收敛=fetch pending 页 promo 清零 */
    const deadline = Date.now() + 60000;
    let confirms = 0;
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
        const btns = [...document.querySelectorAll('button, [role="button"], a')]
          .filter((b) => vis(b))
          .map((b) => ({ text: (b.textContent || '').trim().slice(0, 40), href: b.getAttribute('href') || '' }))
          .filter((b) => b.text && !/privacy|terms|help|about|account|back|learn|menu|sign ?out|clear|search/i.test(b.text));
        return { url: location.href, title: document.title, btns: btns.slice(0, 15) };
      }).catch(() => ({ btns: [] }));
      log(`[观察] ${state.url?.slice(0, 110)} | 候选按钮: ${JSON.stringify(state.btns?.map((b) => b.text))}`);
      /* 页内确认按钮：含 join/accept/加入/接受/确认 且非链接回退类 */
      const conf = (state.btns || []).find((b) => /join|accept|加入|接受|确认|continue|继续/i.test(b.text) && !/promo/i.test(b.href));
      if (conf) {
        const clicked = await page.evaluate((text) => {
          const el = [...document.querySelectorAll('button, [role="button"]')]
            .find((b) => (b.textContent || '').trim().slice(0, 40) === text);
          if (!el) return false;
          el.click();
          return true;
        }, conf.text).catch(() => false);
        if (clicked) { confirms += 1; log(`  → 点了确认按钮 "${conf.text}" (第${confirms}次)`); }
      }
      /* 收敛判定：fetch pending 页看 promo 链接是否清零 */
      const left = await page.evaluate(async (au) => {
        const dec = (h) => h.replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=');
        const h = dec(await (await fetch(`/u/${au}/family/pendinginvitations?hl=en`, { credentials: 'include' })).text());
        return (h.match(/families\.google\.com\/join\/promo/g) || []).length;
      }, authuser).catch(() => -1);
      if (left === 0) { log(`收敛: promo 链接清零，加入完成`); break; }
    }
    log(`观察窗结束 confirms=${confirms} url=${page.url()}`);
  }
}

const out = `/tmp/accept-capture-${email.replace(/[^a-z0-9]/g, '_')}.json`;
fs.writeFileSync(out, JSON.stringify(capture, null, 1));
log(`抓包落盘: ${out} (req=${capture.requests.length} res=${capture.responses.length} nav=${capture.navigations.length})`);
await page.close().catch(() => {});
browser.close();
process.exit(0);
