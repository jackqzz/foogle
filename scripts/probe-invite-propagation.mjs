#!/usr/bin/env node
/** 邀请传播延迟实测：对母号窗发一次 xN05r（建议对已挂邀请的邮箱，测去重响应形态），
 *  之后 ~90s 内每 3s 同时盯 SSR HTML 与渲染态 DOM 的 kind=i 锚点，
 *  回答两个问题：① SSR 滞后多久 ② 渲染态 DOM 何时可见（复核口该信哪个）。 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';

const email = String(process.argv[2] || '').trim().toLowerCase();          // 母号
const target = String(process.argv[3] || '').trim().toLowerCase();         // 被邀请子号
const dryRun = process.argv.includes('--dry-run');                          // 只扫不发
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!email || !target) { console.error('用法: probe-invite-propagation.mjs <母号email> <子号email> [--dry-run]'); process.exit(1); }

const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`无账号 ${email}`); process.exit(1); }
const dirId = acc.adsProfileId || acc.browserProfileId;
if (!dirId) { console.error(`${email} 无 Roxy 环境`); process.exit(1); }
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
const page = await context.newPage();
await page.goto('https://myaccount.google.com/u/0/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(1500);

const scan = async () => page.evaluate(async (target) => {
  const dec = (h) => h.replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const html = dec(await (await fetch('https://myaccount.google.com/u/0/family/details?hl=en', { credentials: 'include' })).text());
  const ssrI = [...html.matchAll(/href="family\/member\/i\/(-?\d+)"[^>]*>([\s\S]{1,600}?)<\/a>/g)]
    .map((m) => ({ id: m[1], text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) }));
  /* 渲染态（本页 DOM，不导航）：成员链接文本 */
  const domI = [...document.querySelectorAll('a[href*="family/member/i/"]')]
    .map((a) => ({ id: (a.getAttribute('href') || '').match(/i\/(-?\d+)/)?.[1] || '', text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) }));
  const has = (list) => list.some((x) => x.text.toLowerCase().includes(target.split('@')[0]));
  return { ssrCount: ssrI.length, ssrHasTarget: has(ssrI), ssrI, domCount: domI.length, domHasTarget: has(domI), domI };
}, target);

const t0 = Date.now();
const rel = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const base = await scan();
log(`${rel()} 基线 SSR i锚点=${base.ssrCount}(target=${base.ssrHasTarget}) DOM i锚点=${base.domCount}(target=${base.domHasTarget})`);
log(`  SSR条目: ${JSON.stringify(base.ssrI)}`);
log(`  DOM条目: ${JSON.stringify(base.domI)}`);
if (!dryRun) {
  /* 与 inviteViaRpc 完全同款发邀请（裸发录原始响应） */
  const send = await page.evaluate(async (email) => {
    const base = 'https://myaccount.google.com';
    const html = await (await fetch(`${base}/u/0/family/details?hl=en`, { credentials: 'include' })).text();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], [[null, [email], null, 3, null, null, null, null, null, 1, email]]];
    const outer = [[['xN05r', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({ rpcids: 'xN05r', 'source-path': '/family/invitemembers', 'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2' });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body });
    const text = await r.text();
    const wm = text.match(/"wrb\.fr","xN05r","((?:[^"\\]|\\.)*)"/);
    let payload = null;
    try { payload = wm ? JSON.parse(JSON.parse(`"${wm[1]}"`)) : null; } catch {}
    return { status: r.status, errCode: text.match(/null,null,null,\[(\d+)\]/)?.[1] || '', payload, raw: text.slice(0, 500) };
  }, target);
  log(`${rel()} xN05r 发出 status=${send.status} errCode=${send.errCode || '-'} payload=${JSON.stringify(send.payload)}`);
  log(`  raw: ${send.raw.slice(0, 300)}`);
}
/* 轮询：SSR 每拍 fetch；渲染态每拍 reload+扫 DOM（渲染数据来自客户端取数，可能先于 SSR 快照） */
let lastSig = '';
for (let i = 0; i < 30; i++) {
  await sleep(3000);
  const s = await scan().catch((e) => ({ error: String(e).slice(0, 80) }));
  const sig = JSON.stringify([s.ssrCount, s.ssrHasTarget, s.domCount, s.domHasTarget]);
  if (sig !== lastSig) {
    lastSig = sig;
    log(`${rel()} SSR i=${s.ssrCount}(target=${s.ssrHasTarget}) DOM i=${s.domCount}(target=${s.domHasTarget}) ${s.error || ''}`);
    if (s.ssrHasTarget && s.domHasTarget) { log('双侧均见 → 传播完成'); break; }
  }
  if (i % 4 === 3) await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
}
await browser.close().catch(() => {});
