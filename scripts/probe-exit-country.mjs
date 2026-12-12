#!/usr/bin/env node
/** 查账号对应浏览器窗的真实出口 IP+国家（窗内 fetch geo 接口）+ Roxy env 代理配置 */
import { loadPlaywright } from '../src/pw.js';
import { listAccounts, getPoolContainer } from '../src/store.js';
import { adsActiveEndpoint, adsStartBrowser, adsWaitCdp, roxyRequest, workspaceId } from '../src/roxy.js';

const emails = process.argv.slice(2);
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ws = await workspaceId();
for (const email of emails) {
  const acc = listAccounts().find((a) => String(a.email).toLowerCase() === email.toLowerCase());
  if (!acc) { log(`${email}: 无账号`); continue; }
  const dirId = acc.poolContainerId ? getPoolContainer(acc.poolContainerId)?.dirId : (acc.adsProfileId || acc.browserProfileId);
  log(`── ${email} dirId=${dirId}`);
  /* Roxy env 代理配置 */
  try {
    const data = await roxyRequest(`/browser/list?workspaceId=${encodeURIComponent(ws)}&page_index=1&page_size=50&dirIds=${encodeURIComponent(dirId)}`);
    const rows = Array.isArray(data) ? data : data?.rows || [];
    const row = rows.find?.((r) => String(r.dirId) === String(dirId)) || rows[0];
    if (row) {
      const pxy = row.proxy || row.proxyInfo || row.proxy_list || {};
      log(`  env proxy: ${JSON.stringify(pxy).slice(0, 200)}`);
    }
  } catch (e) { log(`  env 信息失败: ${e.message}`); }
  /* 窗内出口 IP+国家 */
  let endpoint = await adsActiveEndpoint(dirId);
  if (!endpoint) {
    try { endpoint = (await adsStartBrowser(dirId, {})).cdpEndpoint; await adsWaitCdp(endpoint, { timeoutMs: 30000 }); }
    catch (e) { log(`  开窗失败: ${e.message}`); continue; }
  }
  const pw = await loadPlaywright();
  const browser = await pw.chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  const page = await context.newPage();
  const geo = await page.evaluate(async () => {
    const out = {};
    try {
      const r = await fetch('https://ipinfo.io/json', { credentials: 'omit' });
      const j = await r.json();
      out.ipinfo = { ip: j.ip, country: j.country, region: j.region, city: j.city, org: j.org };
    } catch (e) { out.ipinfoErr = String(e).slice(0, 80); }
    try {
      const r2 = await fetch('https://www.googleapis.com/geolocation/v1/geolocate?key=', { method: 'POST' });
      out.gApi = r2.status;
    } catch { /* 无 key 跳过 */ }
    return out;
  }).catch((e) => ({ err: String(e.message || e).slice(0, 120) }));
  log(`  出口: ${JSON.stringify(geo)}`);
  await page.close().catch(() => {});
  browser.close();
}
process.exit(0);
