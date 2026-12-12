#!/usr/bin/env node
/** UI 邀请发送抓包（2026-12-12）：在母号窗口录下 UI 发送邀请的真实 batchexecute 载荷，
 * 与 inviteViaRpc 冻结的 xN05r 形状 diff——码 6 之谜：UI 能发、协议被拒。
 * 用法: node scripts/capture-family-invite.mjs <masterEmail> <inviteeEmail> [--dry]
 *   --dry = 走到点击最终发送前停手（只录页面/按钮，不真发）。 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';

const masterEmail = String(process.argv[2] || '').trim().toLowerCase();
const invitee = String(process.argv[3] || '').trim().toLowerCase();
const dry = process.argv.includes('--dry');
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === masterEmail);
if (!acc) { console.error(`无账号 ${masterEmail}`); process.exit(1); }
const dirId = acc.poolContainerId ? getPoolContainer(acc.poolContainerId)?.dirId : (acc.adsProfileId || acc.browserProfileId);
if (!dirId) { console.error(`${masterEmail} 无可用浏览器环境`); process.exit(1); }
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
const page = await context.newPage();

const reqs = [];
page.on('request', (req) => {
  if (!req.url().includes('batchexecute')) return;
  const u = new URL(req.url());
  const rpcid = u.searchParams.get('rpcids') || '?';
  const pd = req.postData() || '';
  const fm = pd.match(/f\.req=([^&]+)/);
  let inner = '';
  try { inner = fm ? decodeURIComponent(fm[1]) : ''; } catch { inner = fm?.[1] || ''; }
  reqs.push({ rpcid, inner: inner.slice(0, 600), full: inner });
  log(`RPC 请求 ${rpcid}: ${inner.slice(0, 400)}`);
});
page.on('response', async (res) => {
  if (!res.url().includes('batchexecute')) return;
  const t = await res.text().catch(() => '');
  log(`RPC 响应 ${res.status()}: ${t.slice(0, 500)}`);
});

await page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
await sleep(4000);

/* 找发送邀请入口：页面上 "Send invitations (N left)" / 邀请相关按钮 */
const afford = await page.evaluate(() => [...document.querySelectorAll('button, [role="button"], a')]
  .map((b) => ({ tag: b.tagName, role: b.getAttribute('role') || '', text: (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60), vis: !!b.getClientRects().length }))
  .filter((b) => b.text && /invit|邀请|send/i.test(b.text)));
log(`邀请入口候选: ${JSON.stringify(afford)}`);

/* 点第一个可见的邀请按钮 */
let opened = false;
for (const sel of ['button:has-text("Send invitation")', 'button:has-text("Send invitations")', '[role="button"]:has-text("Send invitation")', 'button:has-text("邀请")', '[role="button"]:has-text("邀请")', 'a:has-text("Send invitation")']) {
  const el = page.locator(sel).first();
  if (await el.isVisible().catch(() => false)) { await el.click().catch(() => {}); log(`点击: ${sel}`); opened = true; break; }
}
if (!opened) { log('!! 没找到邀请按钮，dump 全部可见按钮'); const all = await page.evaluate(() => [...document.querySelectorAll('button,[role="button"],a')].filter((b) => b.getClientRects().length).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50)).filter(Boolean).slice(0, 40)); log(JSON.stringify(all)); }

await sleep(3000);
log(`点击后落页: ${page.url()}`);
/* 邀请表单可能在弹窗或独立页（Send invitations 是 <a> 导航）——两处都找 */
const dialogInfo = await page.evaluate(() => {
  const dlg = document.querySelector('[role="dialog"]');
  const scope = dlg || document;
  return {
    hasDialog: Boolean(dlg),
    inputs: [...scope.querySelectorAll('input')].map((i) => ({ type: i.type, ph: i.placeholder || '', vis: !!i.getClientRects().length })),
    buttons: [...scope.querySelectorAll('button, [role="button"]')].map((b) => ({ text: (b.textContent || '').trim().slice(0, 40), vis: !!b.getClientRects().length })).filter((b) => b.text && b.vis)
  };
});
log(`表单: ${JSON.stringify(dialogInfo)}`);

const inp = page.locator('input:visible').first();
if (await inp.isVisible().catch(() => false)) {
  await inp.click();
  await inp.pressSequentially(invitee, { delay: 30 }).catch(() => inp.fill(invitee));
  await sleep(2500);
  log(`已填 ${invitee}，等建议列表`);
  /* 建议下拉：role=option / listbox 项 / 含邮箱文本的可点元素——必须选中才解锁 Send */
  const sugg = await page.evaluate((em) => [...document.querySelectorAll('[role="option"], [role="listbox"] *, li, [data-email], ul *')]
    .filter((e) => (e.textContent || '').includes(em) && e.getClientRects().length)
    .slice(0, 5)
    .map((e) => ({ tag: e.tagName, role: e.getAttribute('role') || '', text: e.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) })), invitee);
  log(`建议项: ${JSON.stringify(sugg)}`);
  const optSel = `[role="option"]:has-text("${invitee}"), li:has-text("${invitee}")`;
  const opt = page.locator(optSel).first();
  if (await opt.isVisible().catch(() => false)) { await opt.click().catch((e) => log(`建议点击失败: ${e.message}`)); log('已点建议项'); }
  else { /* 兜底：回车确认输入的邮箱 */
    await inp.press('Enter').catch(() => {});
    log('无建议项，回车兜底');
  }
  await sleep(1500);
  /* 弹窗内发送按钮 */
  const btns = await page.evaluate(() => [...document.querySelectorAll('button, [role="button"]')]
    .map((b) => ({ text: (b.textContent || '').trim().slice(0, 40), vis: !!b.getClientRects().length, disabled: b.disabled || b.getAttribute('aria-disabled') === 'true' }))
    .filter((b) => b.text && b.vis));
  log(`可见按钮: ${JSON.stringify(btns)}`);
  const sendSel = 'button:has-text("Send invitation"), button:has-text("Send"), [role="button"]:has-text("Send invitation"), [role="button"]:has-text("Send"), button:has-text("发送邀请"), button:has-text("发送"), [role="button"]:has-text("发送")';
  const sb = page.locator(sendSel).first();
  if (await sb.isVisible().catch(() => false)) {
    if (dry) { log('DRY：到发送键前停手'); }
    else {
      await sb.click().catch((e) => log(`发送点击失败: ${e.message}`));
      log('已点发送，等 8s 收 RPC');
      await sleep(8000);
      /* 若还有确认层（"发送邀请"二确），再点一轮 */
      const again = page.locator(sendSel).first();
      if (await again.isVisible().catch(() => false)) { await again.click().catch(() => {}); log('二次确认已点'); await sleep(6000); }
    }
  } else log('!! 没找到发送按钮');
} else log('!! 没找到邮箱输入框');

log(`共录到 ${reqs.length} 个 batchexecute 请求`);
for (const r of reqs) log(`  rpcids=${r.rpcid} inner=${r.full.slice(0, 500)}`);
await page.close().catch(() => {});
browser.close();
process.exit(0);
