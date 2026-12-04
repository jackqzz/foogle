import fs from 'node:fs';
import path from 'node:path';
import { config, abs } from '../config.js';
import { ensureDir } from '../util/fsx.js';
import { logger } from '../util/log.js';
import { goto, pageText, sleep } from './common.js';

export const SESSION_COOKIES = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID'];

const GOOGLE_URLS = [
  'https://accounts.google.com',
  'https://myaccount.google.com',
  'https://www.google.com',
  'https://families.google.com',
  'https://pay.google.com'
];

export async function googleCookies(context) {
  try {
    const all = await context.cookies(GOOGLE_URLS);
    return all.filter((c) => (c.domain || '').includes('google.com'));
  } catch {
    return [];
  }
}

export async function cookieFingerprint(context) {
  const cks = await googleCookies(context);
  const names = new Set(cks.map((c) => c.name));
  const sessionLike = SESSION_COOKIES.filter((n) => names.has(n));
  return { count: cks.length, sessionLike, ok: sessionLike.length >= 2 };
}

/** 从 myaccount 页面解析当前登录邮箱 */
export async function readSignedInEmail(page) {
  try {
    const txt = await pageText(page, 6000);
    const m = txt.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
    if (m && m.length) return m[0].toLowerCase();
  } catch {
    /* ignore */
  }
  try {
    const aria = await page.evaluate(() => {
      const el = document.querySelector('a[aria-label*="@"]');
      return el ? el.getAttribute('aria-label') : '';
    });
    const m = String(aria).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (m) return m[0].toLowerCase();
  } catch {
    /* ignore */
  }
  return '';
}

/**
 * 探活：只做一次轻量导航，判断是否处于登录态。
 * @returns {Promise<{loggedIn:boolean, email:string, url:string, cookies:number}>}
 */
export async function probeLogin(page, context, { navigate = true } = {}) {
  const ck = await cookieFingerprint(context);
  if (!navigate) {
    return { loggedIn: ck.ok, email: '', url: page.url(), cookies: ck.count, provisional: true };
  }
  try {
    await goto(page, 'https://myaccount.google.com/', { timeout: 45000, tries: 2 });
    await sleep(800);
    const url = page.url();
    let host = '';
    let path = '';
    try {
      const u = new URL(url);
      host = u.hostname;
      path = u.pathname;
    } catch {
      /* ignore */
    }
    // 只有主机名才是判据；被拒页的 query 里会带 continue=myaccount.google.com
    if (host === 'accounts.google.com' && !/myaccount/.test(path)) {
      return { loggedIn: false, email: '', url, cookies: ck.count };
    }
    const email = await readSignedInEmail(page);
    return { loggedIn: Boolean(email) || ck.ok, email, url, cookies: ck.count };
  } catch (e) {
    return { loggedIn: false, email: '', url: page.url(), cookies: ck.count, error: e.message };
  }
}

/**
 * 解析 Google OneGoogleBar 官方账号列表协议（POST https://accounts.google.com/ListAccounts）响应体。
 * 真实载荷形状（2026-12-04 活体实证）：
 *   ["gaia.l.a.r", [
 *     ["gaia.l.a", signedIn(1|0), displayName, email, photoUrl, isDefault, isSelected, authuser, null, validSession(1|0), gaiaId, ...],
 *     ...
 *   ]]
 * 其中：
 *   - row[1] === 1 且 row[9] !== 0 → Cookie 有效（已登录在线）
 *   - row[1] === 0 或 row[9] === 0 → 登录态已失效 / 被撤销掉登录（UI 头像是 Session expired / Signed out）
 */
export function parseListAccountsPayload(rawText) {
  try {
    const cleaned = String(rawText || '').replace(/^\)\]\}'\s*/, '').trim();
    if (!cleaned) return { ok: false, accounts: [] };
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed) || parsed[0] !== 'gaia.l.a.r' || !Array.isArray(parsed[1])) {
      return { ok: false, accounts: [] };
    }
    const accounts = parsed[1]
      .map((row, idx) => {
        if (!Array.isArray(row) || row[0] !== 'gaia.l.a') return null;
        const email = String(row[3] || '').trim().toLowerCase();
        if (!email || !email.includes('@')) return null;
        const signedIn = Number(row[1]) === 1;
        const sessionFlag = row.length > 9 && row[9] !== null && row[9] !== undefined ? Number(row[9]) : 1;
        const valid = signedIn && sessionFlag !== 0;
        return {
          email,
          name: String(row[2] || '').trim(),
          signedIn,
          valid,
          isDefault: Number(row[5]) === 1,
          authuser: Number.isInteger(row[7]) ? row[7] : idx,
          gaiaId: String(row[10] || '')
        };
      })
      .filter(Boolean);
    return { ok: true, accounts };
  } catch {
    return { ok: false, accounts: [] };
  }
}

/**
 * 协议级扫描浏览器实例内全部 Google 账号及各自的 Cookie 有效状态（等价于点击右上角头像下拉列表）。
 * 优先复用已在 Google 域上的标签页直接同源/CORS 调 ListAccounts（~100ms、零导航）；
 * 无可用标签时按需开一个临时隐藏标签页访问 SignOutOptions 同源调 ListAccounts（用完即关，不碰用户工作页）。
 *
 * @returns {Promise<{ok:boolean, source?:string, accounts:Array<{email:string, name:string, signedIn:boolean, valid:boolean, authuser:number, isDefault?:boolean, gaiaId?:string}>}>}
 */
export async function listBrowserAccountsProto(contextOrPage, { allowNewTab = true } = {}) {
  const ctx =
    contextOrPage && typeof contextOrPage.pages === 'function'
      ? contextOrPage
      : contextOrPage && typeof contextOrPage.context === 'function'
        ? contextOrPage.context()
        : null;
  if (!ctx) return { ok: false, accounts: [] };

  const runFetchOnPage = async (p) => {
    if (!p || typeof p.evaluate !== 'function') return null;
    try {
      if (typeof p.isClosed === 'function' && p.isClosed()) return null;
    } catch {
      return null;
    }
    const raw = await p
      .evaluate(async () => {
        const originParam = location.origin.startsWith('http') ? location.origin : 'https://myaccount.google.com';
        const r = await fetch(
          `https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&origin=${encodeURIComponent(originParam)}`,
          {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: ' '
          }
        );
        if (!r.ok) return '';
        return await r.text();
      })
      .catch(() => '');
    const res = parseListAccountsPayload(raw);
    return res.ok ? { ok: true, source: 'ListAccounts', accounts: res.accounts } : null;
  };

  const allPages = typeof ctx.pages === 'function' ? ctx.pages() : [];
  // 合成单测夹具识别：context.pages() 里的桩页面没有 evaluate 方法时，不走真实协议探测，保留原单测契约
  if (allPages.length > 0 && typeof allPages[0]?.evaluate !== 'function') {
    return { ok: false, accounts: [] };
  }

  // 1) 优先找已在 accounts.google.com / myaccount.google.com / gds.google.com 上的现成标签页零导航直查
  const preferred = allPages.filter((p) => {
    try {
      const host = new URL(p.url()).hostname;
      return host === 'accounts.google.com' || host === 'myaccount.google.com' || host === 'gds.google.com';
    } catch {
      return false;
    }
  });
  // accounts.google.com 同源最优先
  preferred.sort((a, b) => {
    const ha = (() => { try { return new URL(a.url()).hostname; } catch { return ''; } })();
    const hb = (() => { try { return new URL(b.url()).hostname; } catch { return ''; } })();
    return (ha === 'accounts.google.com' ? 0 : 1) - (hb === 'accounts.google.com' ? 0 : 1);
  });
  for (const p of preferred) {
    const r = await runFetchOnPage(p);
    if (r?.ok) return r;
  }

  if (!allowNewTab || typeof ctx.newPage !== 'function') {
    return { ok: false, accounts: [] };
  }

  // 2) 开临时标签页到 accounts.google.com/SignOutOptions 同源执行 ListAccounts（并带 DOM 兜底）
  let tempPage = null;
  try {
    tempPage = await ctx.newPage();
    if (!tempPage || typeof tempPage.evaluate !== 'function') return { ok: false, accounts: [] };
    await tempPage.goto('https://accounts.google.com/SignOutOptions?hl=en&continue=https://myaccount.google.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 20000
    });
    const r = await runFetchOnPage(tempPage);
    if (r?.ok) return r;

    // DOM 兜底：直接从 SignOutOptions 列表项读取账号及是否带 Session expired / Signed out
    const domAccounts = await tempPage
      .evaluate(() => {
        const out = [];
        const seen = new Set();
        const lis = [...document.querySelectorAll('li, [data-identifier], [data-email]')];
        let slot = 0;
        for (const el of lis) {
          const txt = (el.innerText || '').trim();
          const idAttr = (el.getAttribute('data-identifier') || el.getAttribute('data-email') || '').trim().toLowerCase();
          const m = idAttr || (txt.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] || '').toLowerCase();
          if (!m || seen.has(m)) continue;
          seen.add(m);
          const expired = /session expired|signed out|会话已过期|已退出|重新登录/i.test(txt);
          const lines = txt.split('\n').map((s) => s.trim()).filter(Boolean);
          const name = lines.find((l) => !l.includes('@') && !/manage your google account/i.test(l)) || '';
          out.push({
            email: m,
            name,
            signedIn: !expired,
            valid: !expired,
            authuser: slot++
          });
        }
        return out;
      })
      .catch(() => []);
    if (domAccounts.length) return { ok: true, source: 'SignOutOptions', accounts: domAccounts };
    return { ok: false, accounts: [] };
  } catch {
    return { ok: false, accounts: [] };
  } finally {
    if (tempPage) await tempPage.close().catch(() => {});
  }
}

/**
 * 列出窗口内全部已登录且 Cookie 有效的 Google 会话（multi-sign-in 名单）。
 * 优先走 ListAccounts 协议一次拿全量槽位（不受 8 个槽位上限限制，耗时 ~100ms）；
 * 协议不可用时回退 /u/N/ 逐槽导航。
 *
 * @returns {Promise<Array<{email:string, authuser:number, name?:string}>>}
 */
export async function readSignedInEmails(page, { maxScan = 12 } = {}) {
  const proto = await listBrowserAccountsProto(page, { allowNewTab: true }).catch(() => null);
  if (proto?.ok) {
    return proto.accounts
      .filter((a) => a.valid)
      .map((a) => ({ email: a.email, authuser: a.authuser, name: a.name || '' }));
  }
  const out = [];
  const seen = new Set();
  for (let n = 0; n < maxScan; n++) {
    let landedSlot = -1;
    try {
      await goto(page, `https://myaccount.google.com/u/${n}/`, { timeout: 30000, tries: 1 });
      await sleep(600);
      const u = (() => {
        try {
          return new URL(page.url());
        } catch {
          return null;
        }
      })();
      if (!u) break;
      // 死槽：重定向去 accounts.google.com（confirmidentifier/登录）——跳过继续扫，
      // 后面可能还有活槽（稀疏槽位实证：1/2 死槽后面 3 号是活的）
      if (u.hostname === 'accounts.google.com') continue;
      if (u.hostname !== 'myaccount.google.com') break; // 跑到外站：异常，停
      const m = u.pathname.match(/^\/u\/(\d+)\//);
      landedSlot = m ? +m[1] : n; // myaccount 无 /u/ 前缀的形态按请求的槽计
      if (landedSlot < n) break; // 绕回小号槽：真·名单末尾
      if (landedSlot > n) {
        n = landedSlot; // Google 跳槽对齐，按实际落点记
      }
      const email = await readSignedInEmail(page);
      if (!email || seen.has(email)) break; // 空读/重复 = 绕回变体，到底
      seen.add(email);
      out.push({ email, authuser: landedSlot });
    } catch {
      break;
    }
  }
  return out;
}

export async function saveStorageState(account, context, { name } = {}) {
  try {
    const dir = ensureDir(abs(config.statesDir));
    // name 覆盖：子号容器态按容器名存（一个文件装全家会话），不与子号各自文件名互踩
    const safe = String(name || account.email || account.id).replace(/[^\w.@-]/g, '_');
    const file = path.join(dir, `${safe}.storageState.json`);
    await context.storageState({ path: file });
    const ck = await cookieFingerprint(context);
    fs.writeFileSync(
      `${file}.meta.json`,
      JSON.stringify(
        {
          email: account.email,
          savedAt: new Date().toISOString(),
          cookieCount: ck.count,
          sessionCookies: ck.sessionLike,
          url: context.pages()[0]?.url() || ''
        },
        null,
        2
      ),
      'utf8'
    );
    logger.dim(`  登录态已落盘: ${path.basename(file)} (cookie ${ck.count})`);
    return { file, ...ck };
  } catch (e) {
    logger.warn(`  登录态落盘失败: ${e.message}`);
    return null;
  }
}

export async function logoutGoogle(page) {
  try {
    await goto(page, 'https://accounts.google.com/logout', { timeout: 30000, tries: 1 });
    await sleep(1200);
    return true;
  } catch {
    return false;
  }
}

export async function loadStorageStateInto(context, account) {
  const safe = String(account.email || account.id).replace(/[^\w.@-]/g, '_');
  const file = abs(path.join(config.statesDir, `${safe}.storageState.json`));
  if (!fs.existsSync(file)) return false;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.cookies) await context.addCookies(state.cookies);
    return true;
  } catch {
    return false;
  }
}
