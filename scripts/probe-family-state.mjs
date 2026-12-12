#!/usr/bin/env node
/** 子号家庭状态取证：details 成员锚点 / pending 邀请数 / join error 页文案 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { verifyContainerAccount } from '../src/google/container-identity.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const errorToken = process.argv.find((a) => a.startsWith('--err='))?.split('=')[1] || '';
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`无账号 ${email}`); process.exit(1); }
/* 池容器子号用池窗；母号/独立号用自己的 Roxy 环境（adsProfileId=dirId） */
const dirId = acc.poolContainerId ? getPoolContainer(acc.poolContainerId)?.dirId : (acc.adsProfileId || acc.browserProfileId);
if (!dirId) { console.error(`${email} 无可用浏览器环境`); process.exit(1); }
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
/* 母号窗=单会话恒 authuser=0；池容器才需要槽位取证 */
let au = 0;
if (acc.poolContainerId) {
  const proof = await verifyContainerAccount(context, email).catch(() => ({}));
  au = Number.isSafeInteger(proof?.authuser) ? proof.authuser : 0;
}
log(`authuser=${au}`);

const page = await context.newPage();
await page.goto(`https://myaccount.google.com/u/${au}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
await sleep(1500);
const scan = await page.evaluate(async (au) => {
  const dec = (h) => h.replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const get = (u) => fetch('https://myaccount.google.com' + u, { credentials: 'include' }).then((r) => r.text());
  const details = dec(await get(`/u/${au}/family/details?hl=en`));
  const pending = dec(await get(`/u/${au}/family/pendinginvitations?hl=en`));
  return {
    detailsMembers: [...details.matchAll(/family\/member\/([gi])\/(-?\d+)/g)].map((m) => m[1] + ':' + m[2]),
    detailsFamilyHints: /家庭管理员|Family manager|your family|删除家庭群组|Delete Family/i.test(details),
    pendingPromos: [...pending.matchAll(/join\/promo\/t\/([A-Za-z0-9_-]+)/g)].map((m) => m[1]),
    pendingTextHint: /join a family|family group/i.test(pending)
  };
}, au);
log(`details 成员锚点(SSR): ${JSON.stringify(scan.detailsMembers)} | 有家庭标记: ${scan.detailsFamilyHints}`);
log(`pending promo tokens: ${JSON.stringify(scan.pendingPromos)}`);

/* 渲染态 DOM 扫描：SSR 扫不到不代表页面没有——JS 渲染的行不在静态 HTML 里 */
await page.goto(`https://myaccount.google.com/u/${au}/family/details?hl=en`, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
await sleep(3000);
const rendered = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('a[href*="family/member"], [data-member-id], li, c-wiz > div')];
  const memberLinks = [...document.querySelectorAll('a[href*="family/member/"]')].map((a) => ({
    href: (a.getAttribute('href') || '').slice(0, 80),
    text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  }));
  const bodyEmails = (document.body?.innerText || '').match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
  const inviteHints = /invitation|邀请|pending|sent|待处理|已发送/i.test(document.body?.innerText || '');
  return { memberLinks: memberLinks.slice(0, 15), bodyEmails: [...new Set(bodyEmails)], inviteHints, text: (document.body?.innerText || '').slice(0, 1500) };
});
log(`渲染态 member 链接: ${JSON.stringify(rendered.memberLinks)}`);
log(`渲染态页面内邮箱: ${JSON.stringify(rendered.bodyEmails)} | 含邀请字样: ${rendered.inviteHints}`);
log(`渲染态文本(前600): ${rendered.text.slice(0, 600).replace(/\n/g, ' | ')}`);

if (errorToken) {
  page.on('request', (req) => {
    if (req.url().includes('batchexecute')) log(`REQ ${req.url().slice(0, 140)}\n  post: ${(req.postData() || '').slice(0, 300)}`);
  });
  page.on('response', async (res) => {
    if (res.url().includes('batchexecute')) {
      const t = await res.text().catch(() => '');
      log(`RES ${res.status()}: ${t.slice(0, 400)}`);
    }
  });
  await page.goto(`https://myaccount.google.com/u/${au}/family/join/error/t/${errorToken}?hl=en`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  await sleep(2500);
  const txt = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 600));
  log(`join/error 页文案: ${txt}`);
  /* 找页面上的「加入这个家人群组」按钮（各种角色/标签都试） */
  const btns = await page.evaluate(() => [...document.querySelectorAll('button, [role="button"], div[tabindex], a')]
    .map((b) => ({ tag: b.tagName, role: b.getAttribute('role') || '', text: (b.textContent || '').trim().slice(0, 40), vis: !!b.getClientRects().length }))
    .filter((b) => b.text && /加入|join|accept/i.test(b.text)));
  log(`含加入字样的元素: ${JSON.stringify(btns)}`);
  /* 真鼠标点第一个可见的 */
  const sel = btns.find((b) => b.vis);
  if (sel) {
    try {
      await page.locator(`${sel.tag.toLowerCase()}${sel.role ? `[role="${sel.role}"]` : ''}:has-text("${sel.text.slice(0, 20)}")`).first().click({ timeout: 4000 });
      log(`点击 "${sel.text}"，等 6s 看响应`);
      await sleep(6000);
      log(`落地: ${page.url()}`);
      const after = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400));
      log(`点击后页面: ${after}`);
    } catch (e) { log(`点击失败: ${e.message}`); }
  }
}
await page.close().catch(() => {});
browser.close();
process.exit(0);
