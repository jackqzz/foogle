#!/usr/bin/env node
/** 实测新版 listFamilyEntries（渲染态 DOM 版）+ inviteViaRpc 复核链路 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp } from '../src/roxy.js';
import { listFamilyEntries, inviteViaRpc } from '../src/google/family-proto.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const reInvite = String(process.argv[3] || '').trim().toLowerCase();
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
if (!email) { console.error('用法: test-list-entries.mjs <母号email> [重发邀请子号email]'); process.exit(1); }
const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email);
if (!acc) { console.error(`无账号 ${email}`); process.exit(1); }
const dirId = acc.adsProfileId || acc.browserProfileId;
let endpoint = await adsActiveEndpoint(dirId);
if (!endpoint) { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
const pw = await loadPlaywright();
const browser = await pw.chromium.connectOverCDP(endpoint);
const page = await browser.contexts()[0].newPage();

const listed = await listFamilyEntries(page, { authuser: 0 });
log(`entries=${listed.entries.length} hasAuth=${listed.hasAuth}`);
for (const e of listed.entries) log(`  ${e.kind} id=${e.id} name=${e.name} email=${e.email} role=${e.role}`);

if (reInvite) {
  const r = await inviteViaRpc(page, reInvite, { authuser: 0, log: console.log });
  log(`inviteViaRpc(${reInvite}) → ${JSON.stringify(r).slice(0, 400)}`);
}
await browser.close().catch(() => {});
