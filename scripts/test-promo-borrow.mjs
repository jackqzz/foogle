#!/usr/bin/env node
/** 借用 promo token 实验（2026-12-12）：
 * 验证 families.google.com/join/promo/t/<token> 是 bearer 凭证还是被邀请人绑定。
 * 用法: node scripts/test-promo-borrow.mjs <redeemEmail> <promoToken> [--redeem]
 *   不加 --redeem 只开 promo 链接看落页（无状态变更）；
 *   加 --redeem 在确认页同源注入 SZ903d 真兑换。
 * 复核口径：兑换者 details 出现成员锚点（本号 pending 页没有这条 token，「promo 消失」判定不适用）。 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { verifyContainerAccount } from '../src/google/container-identity.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const promoToken = String(process.argv[3] || '').trim();
const redeem = process.argv.includes('--redeem');
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!email || !promoToken) { console.error('usage: test-promo-borrow.mjs <redeemEmail> <promoToken> [--redeem]'); process.exit(1); }

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`无账号 ${email}`); process.exit(1); }
const dirId = acc.poolContainerId ? getPoolContainer(acc.poolContainerId)?.dirId : (acc.adsProfileId || acc.browserProfileId);
if (!dirId) { console.error(`${email} 无可用浏览器环境`); process.exit(1); }
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
let au = 0;
if (acc.poolContainerId) {
  const proof = await verifyContainerAccount(context, email).catch(() => ({}));
  au = Number.isSafeInteger(proof?.authuser) ? proof.authuser : 0;
}
log(`redeemer=${email} authuser=${au}`);

const page = await context.newPage();
/* 1) 兑换者自身会话材料：at/fSid/bl 从它自己的 pendinginvitations 抓（同 acceptInviteRpc step1） */
await page.goto(`https://myaccount.google.com/u/${au}/family/pendinginvitations?hl=en`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
await sleep(1200);
const creds = await page.evaluate(async (au) => {
  const dec = (h) => h.replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const html0 = await (await fetch(`https://myaccount.google.com/u/${au}/family/pendinginvitations?hl=en`, { credentials: 'include' })).text();
  const html = dec(html0);
  return {
    at: html0.match(/"SNlM0e":"([^"]+)"/)?.[1] || '',
    fSid: html0.match(/"FdrFJe":"([^"]+)"/)?.[1] || '',
    bl: html0.match(/"cfb2h":"([^"]+)"/)?.[1] || '',
    ownPromos: [...html.matchAll(/join\/promo\/t\/([A-Za-z0-9_-]+)/g)].map((m) => m[1])
  };
}, au);
log(`兑换者材料: at=${creds.at ? '✓' : '∅'} fSid=${creds.fSid || '∅'} bl=${creds.bl || '∅'} | 自己 pending promos=${JSON.stringify(creds.ownPromos)}`);

/* 2) promo 真实导航：看落页（确认页=bearer 成立；error=绑定被邀请人） */
const promoUrl = `https://families.google.com/join/promo/t/${promoToken}?hl=en&authuser=${au}`;
log(`打开 promo: ${promoUrl}`);
await page.goto(promoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
await sleep(3000);
const landing = page.url();
const joinToken = landing.match(/family\/join\/t\/([A-Za-z0-9_-]+)/)?.[1] || promoToken;
const landingInfo = await page.evaluate(() => {
  const txt = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 500);
  const joinBtns = [...document.querySelectorAll('button, [role="button"], a')]
    .map((b) => ({ text: (b.textContent || '').trim().slice(0, 40), vis: !!b.getClientRects().length }))
    .filter((b) => b.text && /加入|join|accept/i.test(b.text));
  return { txt, joinBtns: joinBtns.slice(0, 8), title: document.title };
});
log(`落页: ${landing}`);
log(`落页标题: ${landingInfo.title} | joinToken=${joinToken}`);
log(`落页文案: ${landingInfo.txt}`);
log(`含加入按钮: ${JSON.stringify(landingInfo.joinBtns)}`);
const looksConfirmable = /family\/join\/t\//.test(landing) || landingInfo.joinBtns.some((b) => b.vis);
const looksError = /family\/join\/error|can't join|not (for|valid)|expired|无法加入|已过期/i.test(landing + ' ' + landingInfo.txt);
log(`判定: ${looksError ? '❌ error 页 → token 锁被邀请人，方案死' : looksConfirmable ? '✅ 确认页 → bearer 型，可兑换' : '❓ 未知落页，人工看上面文案'}`);

if (redeem && !looksError) {
  /* 3) SZ903d 同源注入（抓包形状原样复刻）；复核改用「兑换者 details 出成员锚点」 */
  const step3 = await page.evaluate(async ({ authuser, token, at, fSid, bl }) => {
    const decodeIn = (h) => h.replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const u = 'https://myaccount.google.com/u/' + authuser;
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], null, null, null, token];
    const outer = [[['SZ903d', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'SZ903d', 'source-path': `/u/${authuser}/family/join/t/${token}`,
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '1'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${u}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    let resultCode = null;
    try {
      const wm = text.match(/"wrb\.fr","SZ903d","((?:[^"\\]|\\.)*)"/);
      const payload = wm ? JSON.parse(JSON.parse(`"${wm[1]}"`)) : null;
      if (Array.isArray(payload) && typeof payload[2] === 'number') resultCode = payload[2];
    } catch { /* */ }
    /* 兑换者侧复核：details 成员锚点出现 = 真进组（self 不算） */
    let members = [];
    for (let i = 0; i < 5 && members.length === 0; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      const dh = decodeIn(await (await fetch(`${u}/family/details?hl=en`, { credentials: 'include' })).text());
      members = [...dh.matchAll(/family\/member\/g\/(-?\d+)/g)].map((m) => m[1]);
    }
    return { status: r.status, errCode, resultCode, members, snippet: text.slice(0, 300) };
  }, { authuser: au, token: joinToken, at: creds.at, fSid: creds.fSid, bl: creds.bl }).catch((e) => ({ error: String(e.message || e).slice(0, 120) }));
  log(`SZ903d 结果: ${JSON.stringify(step3)}`);
  if (step3.members?.length) log('✅✅ 兑换者 details 出现成员锚点 → bearer token 实锤，借邀请入组成立');
  else if (step3.resultCode != null) log(`拒绝码=${step3.resultCode} → 看 join/error 页文案进一步定性`);
  else log('未进组也无拒绝码 → 看 snippet 定性');
}
await page.close().catch(() => {});
browser.close();
process.exit(0);
