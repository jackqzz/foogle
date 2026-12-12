#!/usr/bin/env node
/** xN05r 冷发 vs B3vhdd 预热对照实验（2026-12-12 码 6 之谜）：
 * UI 流程抓包显示发邀请前 invitemembers 页先打 B3vhdd（表单加载 RPC）。
 * 假设：服务端要求「邀请会话预热」，冷发 xN05r → 码 6。
 * 用法: node scripts/test-invite-warmup.mjs <masterEmail> <inviteeEmail>
 * 先预热组（B3vhdd → xN05r）；响应含真邀请记录 = 预热成立。 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';

const masterEmail = String(process.argv[2] || '').trim().toLowerCase();
const invitee = String(process.argv[3] || '').trim().toLowerCase();
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === masterEmail);
if (!acc) { console.error(`无账号 ${masterEmail}`); process.exit(1); }
const dirId = acc.poolContainerId ? getPoolContainer(acc.poolContainerId)?.dirId : (acc.adsProfileId || acc.browserProfileId);
if (!dirId) { console.error(`${masterEmail} 无环境`); process.exit(1); }
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
const page = await context.newPage();
await page.goto('https://myaccount.google.com/family/invitemembers?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
await sleep(3000);
log(`落在 invitemembers: ${page.url()}`);

const r = await page.evaluate(async ({ email, authuser }) => {
  const base = 'https://myaccount.google.com';
  const html = await (await fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
  const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
  const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
  const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
  if (!at) return { error: '无 at 令牌' };
  const fire = async (rpcid, inner, sourcePath) => {
    const outer = [[[rpcid, JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: rpcid, 'source-path': sourcePath,
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const res = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    return { status: res.status, text: await res.text() };
  };
  /* 1) B3vhdd 预热（UI 抓包形状） */
  const warm = await fire('B3vhdd', [[null, null, ['v2', 18, null, ['googleaccount']]]], '/u/0/family/invitemembers');
  await new Promise((r) => setTimeout(r, 1500));
  /* 2) xN05r 发送（与冻结载荷逐字节同形） */
  const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], [[null, [email], null, 3, null, null, null, null, null, 1, email]]];
  const send = await fire('xN05r', inner, '/family/invitemembers');
  return {
    warm: { status: warm.status, snippet: warm.text.slice(0, 200) },
    send: { status: send.status, snippet: send.text.slice(0, 600) }
  };
}, { email: invitee, authuser: 0 });
log(`预热响应: ${r.warm ? `${r.warm.status} ${r.warm.snippet}` : r.error || '?'}`);
log(`发送响应: ${r.send ? `${r.send.status}\n${r.send.snippet}` : '?'}`);
const sent = r.send?.snippet && !/\[\d+\]\]"?,\[/.test(r.send.snippet.slice(0, 60)) && /"[^"]*@gmail/.test(r.send.snippet);
log(`初判: ${r.send?.snippet?.includes(invitee) && r.send.snippet.includes('googleaccount') ? '✅ 载荷含邀请记录——预热成立' : '看响应定性'}`);
await sleep(2000);
/* 复核：details DOM 有没有新 i 锚点 */
await page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
await sleep(3000);
const dom = await page.evaluate((em) => [...document.querySelectorAll('a[href*="family/member/"]')].map((a) => ({ href: a.getAttribute('href'), text: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) })).filter((x) => x.text.includes(em) || x.href.includes('/i/')), invitee);
log(`details DOM 复核: ${JSON.stringify(dom)}`);
await page.close().catch(() => {});
browser.close();
process.exit(0);
