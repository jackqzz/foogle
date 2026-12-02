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
 * 列出窗口内全部已登录 Google 会话（multi-sign-in 名单）。
 *
 * 寻址必须用 `/u/N/` 路径形式——`?authuser=N` 查询参数只是提示，会被路由层改写。
 * 槽位是稀疏的（实测：/u/0 活、/u/1、/u/2 死槽、/u/3 活），死槽重定向到
 * accounts.google.com/confirmidentifier 但**不代表名单结束**——必须跳过继续扫。
 * 唯一的末尾信号是绕回：请求的 N 超出最大槽位时 Google 回落到小号槽（/u/0 或其他
 * 已扫过的槽），或读到的邮箱与已见重复。
 *
 * @returns {Promise<Array<{email:string, authuser:number}>>}
 */
export async function readSignedInEmails(page, { maxScan = 8 } = {}) {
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
