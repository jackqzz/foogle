/* ------------------------------------------------------------------ *
 * Antigravity OAuth 授权流（浏览器内自动化）
 *
 * 流程：auth URL → 已登录会话让 Google 直接给同意页（或账号选择器先点本号）
 *   → 点 Continue/Allow → Google 302 到 http://localhost:51121/oauth-callback?code=...
 *   → 本机没监听该端口（Windows 上更没有），页面会 ERR_CONNECTION_REFUSED，
 *     但 code 已在跳转 URL 里——用 request 事件 + url 轮询双保险截取
 *   → code → exchangeCode → refresh_token 落账号 agy 字段
 * ------------------------------------------------------------------ */

import crypto from 'node:crypto';
import { sameGoogleAccount } from '../util/gmail.js';
import { buildAuthUrl, exchangeCode, verifyTokenEmail, AGY_REDIRECT_URI } from './antigravity.js';
import { goto, clickFirst, fillFirst, shot } from './common.js';
import { logger } from '../util/log.js';
import { totp } from '../totp.js';

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

// 账号选择器行 / 同意页按钮 / 未验证应用警告 的候选选择器
const ACCOUNT_ROW = (email) => [
  `[data-identifier="${email}"]`,
  `li:has-text("${email}")`,
  `div[role="link"]:has-text("${email}")`,
  `div:has(> [data-identifier="${email}"])`
];
const CONSENT_BUTTONS = [
  'button:has-text("Continue")',
  'button:has-text("Allow")',
  'button:has-text("继续")',
  'button:has-text("允许")',
  'span:has-text("Continue")',
  '#submit_approve_access'
  // 不能有 button[type="submit"]：OAuth 流的重验证密码页也是 submit 按钮，
  // 空字段盲点会把页面打成「密码页→报错→密码页」死循环（实证踩过）
];
const ADVANCED_LINKS = [
  'a:has-text("Advanced")',
  'button:has-text("Advanced")',
  'a:has-text("高级")',
  'a:has-text("Go to")'
];

function extractCode(url) {
  try {
    const u = new URL(url);
    if (!u.origin.startsWith('http://localhost:51121') && !u.pathname.includes('oauth-callback')) return null;
    return { code: u.searchParams.get('code'), state: u.searchParams.get('state'), error: u.searchParams.get('error') };
  } catch {
    return null;
  }
}

/**
 * 在已登录会话的 page 上跑完整授权流。
 * @returns {Promise<{ok:boolean, detail:string, refreshToken?:string}>}
 */
export async function authorizeAntigravity(account, page, { timeoutMs = 120000, authuser } = {}) {
  const state = crypto.randomBytes(12).toString('hex');
  const authUrl = buildAuthUrl(state, { authuser });

  // 双保险截 code：request 事件（导航发起即触发）+ url 轮询（导航失败场景）
  let captured = null;
  const onReq = (req) => {
    const hit = extractCode(req.url());
    if (hit && !captured) captured = hit;
  };
  page.on('request', onReq);

  try {
    await goto(page, authUrl, { timeout: 30000 });
    logger.dim(`[${account.email}] 反重力授权页已打开，驱动同意流程…`);

    const deadline = Date.now() + timeoutMs;
    let lastClick = 0;
    while (Date.now() < deadline && !captured) {
      captured = extractCode(page.url());
      if (captured) break;

      // OAuth 流也会撞 Google 重验证门（v3/signin/challenge/pwd|totp）。
      // 注意不能复用 family.js 的 passReauthGate——它把"回到 accounts.google.com"
      // 当过门信号，而 OAuth 全程都在该域上，会一进去就误判已过门。
      const url = page.url();
      if (/challenge\/pwd/.test(url)) {
        if (!account.password) return { ok: false, detail: '重验证门：账号没存密码' };
        const f = await fillFirst(page, ['input[type="password"]'], account.password, { timeout: 8000, label: '重验证密码' });
        if (!f) return { ok: false, detail: '重验证密码页找不到输入框' };
        await clickFirst(page, ['#passwordNext', 'button:has-text("Next")', 'button:has-text("下一步")'], { timeout: 5000, label: '密码页 Next' });
        await page.waitForURL((u) => !u.href.includes('challenge/pwd'), { timeout: 12000 }).catch(() => {});
        await SLEEP(1500);
        continue;
      }
      if (/challenge\/(totp|otp)/.test(url)) {
        if (!account.totp) return { ok: false, detail: '重验证门：触发 TOTP 但账号没存 2FA 密钥' };
        const filled = await fillFirst(
          page,
          ['input[type="tel"]', 'input[inputmode="numeric"]', 'input[autocomplete="one-time-code"]', 'input[type="text"]'],
          String(totp(account.totp)),
          { timeout: 8000, label: 'TOTP 验证码' }
        );
        if (!filled) return { ok: false, detail: 'TOTP 验证页找不到输入框' };
        await clickFirst(page, ['#totpNext', 'button:has-text("Next")', 'button:has-text("下一步")'], { timeout: 5000, label: 'TOTP 页 Next' });
        await page.waitForURL((u) => !u.href.includes('challenge/totp') && !u.href.includes('challenge/otp'), { timeout: 12000 }).catch(() => {});
        await SLEEP(1500);
        continue;
      }
      // 2FA 方式选择页：自动点「Google 身份验证器应用」落到 totp 挑战（与 login.js 同款处理）
      if (/challenge\/selection/.test(url)) {
        const picked = await clickFirst(
          page,
          [
            '[data-challengeid="6"]',
            'button:has-text("Google Authenticator")',
            '[role="button"]:has-text("Authenticator")',
            '[role="link"]:has-text("Authenticator")',
            'li:has-text("Authenticator")',
            'button:has-text("身份验证器")',
            '[role="button"]:has-text("身份验证器")',
            '[role="link"]:has-text("身份验证器")',
            'li:has-text("身份验证器")'
          ],
          { timeout: 6000, label: '身份验证器选项' }
        );
        if (picked) {
          await page.waitForURL((u) => !u.href.includes('challenge/selection'), { timeout: 10000 }).catch(() => {});
          await SLEEP(1000);
        }
        continue;
      }
      if (/challenge\//.test(url) && !/oauth|signin/.test(url)) {
        // 设备确认/手机通知等自动化过不了的门——oauth 路径下的 challenge 前缀词单独放行
        const kind = url.match(/challenge\/[a-z]+/)?.[0] || url.slice(-40);
        if (!/challenge\/(oauth|idv|selector|selection)/.test(url)) {
          return { ok: false, detail: `遇到不支持的重验证类型: ${kind}` };
        }
      }

      // 每秒最多点一次——优先账号选择器（带 email 的行），再同意按钮，最后 Advanced
      if (Date.now() - lastClick > 1200) {
        let clicked = false;
        for (const sel of ACCOUNT_ROW(account.email)) {
          try {
            const el = await page.$(sel);
            if (el && (await el.isVisible())) {
              await el.click({ timeout: 3000 });
              clicked = true;
              break;
            }
          } catch {
            /* 导航中元素失效，跳过 */
          }
        }
        if (!clicked) {
          clicked = await clickFirst(page, CONSENT_BUTTONS, { timeout: 900, label: '同意按钮' }).catch(() => false);
        }
        if (!clicked) {
          await clickFirst(page, ADVANCED_LINKS, { timeout: 600, label: 'Advanced' }).catch(() => {});
        }
        if (clicked) lastClick = Date.now();
      }
      await SLEEP(350);
    }

    if (!captured) {
      await shot(page, account, 'agy-oauth-stuck');
      return { ok: false, detail: '授权流程超时：未等到 localhost 回调（截图已存 artifacts）' };
    }
    if (captured.error) {
      return { ok: false, detail: `Google 拒绝授权: ${captured.error}` };
    }
    if (!captured.code) {
      return { ok: false, detail: '回调到达但无 code 参数' };
    }
    if (captured.state && captured.state !== state) {
      return { ok: false, detail: 'state 校验失败（疑似串会话）' };
    }

    logger.dim(`[${account.email}] 拿到授权码，走链式隧道换 token…`);
    const tok = await exchangeCode(captured.code, account);
    if (!tok.ok) return { ok: false, detail: tok.detail };
    if (!tok.refreshToken) {
      return { ok: false, detail: 'token 交换成功但无 refresh_token（prompt=consent 应保证有）' };
    }
    /* 串号兜底（容器多签命门）：authuser 一旦被忽略，同意流静默落默认号——
       用 access_token 调 userinfo 验明正身，邮箱不符=拒存宁可失败 */
    const ver = await verifyTokenEmail(tok.accessToken, account).catch(() => ({ ok: false }));
    if (ver.ok && ver.email && !sameGoogleAccount(ver.email, account.email)) {
      logger.warn(`[${account.email}] 授权串号！RT 归属 ${ver.email}，已拒存`);
      return { ok: false, detail: `授权串号：凭证归属 ${ver.email} 而非本号，已拒存（authuser=${authuser ?? 'default'} 未生效）` };
    }
    if (!ver.ok) logger.dim(`[${account.email}] userinfo 反查失败（不影响入库）: ${ver.error || ver.status}`);
    return { ok: true, detail: '反重力授权成功，refresh token 已入库', refreshToken: tok.refreshToken };
  } finally {
    page.off('request', onReq);
  }
}

export { AGY_REDIRECT_URI };
