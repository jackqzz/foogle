/* ------------------------------------------------------------------ *
 * Antigravity OAuth 授权流（纯 JS 页面内状态机 + 回调毫秒级本地截获 + 全链路调用遥测）
 *
 * 关键优化（消除旧版 50~80s 卡顿）：
 *  1) page.route 拦截 http://localhost:51121/**：Google 302 发出瞬间在本地 1ms 截下 code
 *     并直接回填 200 HTML，彻底杜绝远端浏览器走 SOCKS5 连 localhost 超时 48s 以及
 *     Playwright locator 等待挂起导航导致的卡死。
 *  2) 页面内纯 JS 单次 evaluate 驱动（账号选择 / 同意按钮 / #submit_approve_access 表单 /
 *     密码与 TOTP 重验证门）：零 Playwright locator 跨网轮询，配合同源 Gmail 规范化比对，
 *     按钮带元素级防抖避免重复提交冲掉首个 code。
 *  3) capturedPromise 全程 Promise.race 抢占唤醒：回调 URL 出现当刻 0ms 跳出循环换票。
 *  4) 全链路调用量记录（telemetry）：统计浏览器请求数（按域名/类型/状态）、提取 OAuth
 *     RPC/表单端点（严格脱敏）、加上 Node 侧换票与 userinfo 耗时，输出汇总并落盘脱敏轨迹。
 * ------------------------------------------------------------------ */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, abs } from '../config.js';
import { ensureDir, stamp } from '../util/fsx.js';
import { sameGoogleAccount } from '../util/gmail.js';
import { buildAuthUrl, exchangeCode, verifyTokenEmail, AGY_REDIRECT_URI } from './antigravity.js';
import { shot } from './common.js';
import { logger } from '../util/log.js';
import { totp } from '../totp.js';

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

const CALLBACK_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>OAuth Complete</title></head>' +
  '<body style="font:13px/1.6 system-ui,sans-serif;padding:28px;color:#334155">' +
  '<b>✓ 授权回调已捕获</b>，正在后台完成凭证交换…</body></html>';

export function extractCode(url) {
  try {
    const u = new URL(url);
    if (!u.origin.startsWith('http://localhost:51121') && !u.pathname.includes('oauth-callback')) return null;
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state');
    const error = u.searchParams.get('error');
    if (!code && !error) return null;
    return { code, state, error };
  } catch {
    return null;
  }
}

/** URL 脱敏：抹掉 code / token / TL 等长凭证值，保留路径、rpcids 与参数名供协议分析 */
export function sanitizeUrl(raw) {
  try {
    const u = new URL(raw);
    const keepKeys = new Set(['rpcids', 'source-path', 'hl', 'authuser', 'login_hint', 'flowName', 'flowEntry', 'response_type', 'prompt', 'access_type', 'client_id', 'redirect_uri']);
    const qs = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (keepKeys.has(k)) {
        qs.push(`${k}=${v.slice(0, 64)}`);
      } else if (/code|token|secret|passwd|password|state|sig/i.test(k)) {
        qs.push(`${k}=[REDACTED]`);
      } else {
        qs.push(`${k}=${v.length > 20 ? `${v.slice(0, 8)}…` : v}`);
      }
    }
    return `${u.origin}${u.pathname}${qs.length ? `?${qs.join('&')}` : ''}`;
  } catch {
    return String(raw || '').slice(0, 120);
  }
}

/** POST 体仅提取字段名与 batchexecute rpcid，绝不记录密码/验证码/令牌值 */
function summarizePostBody(url, postData) {
  if (!postData) return null;
  try {
    const params = new URLSearchParams(postData);
    const keys = [...new Set([...params.keys()])];
    const freq = params.get('f.req');
    let rpcs = [];
    if (freq) {
      try {
        const parsed = JSON.parse(freq);
        if (Array.isArray(parsed?.[0])) {
          rpcs = parsed[0].map((item) => item?.[0]).filter(Boolean);
        }
      } catch { /* ignore */ }
    }
    return { keys: keys.slice(0, 20), ...(rpcs.length ? { rpcs } : {}), bytes: postData.length };
  } catch {
    return { bytes: String(postData).length };
  }
}

function saveTraceArtifact(account, trace) {
  try {
    const safeName = String(account.email || account.id || 'account').replace(/[^\w.@-]/g, '_');
    const dir = ensureDir(abs(path.join(config.artifactsDir, safeName)));
    const file = path.join(dir, `${stamp()}-agauth-trace.json`);
    fs.writeFileSync(file, JSON.stringify(trace, null, 2), 'utf8');
    return path.relative(process.cwd(), file);
  } catch {
    return null;
  }
}

/**
 * 页面内纯 JS 单步驱动器（在浏览器内一次完成检查与原生 DOM 操作，零 Playwright locator 往返）。
 * 注意：此函数会被序列化进浏览器执行，内部不得引用外部模块变量。
 */
function inPageOAuthDriver({ email, password, totpCode }) {
  const now = Date.now();
  const href = String(window.location.href || '');
  const pathName = String(window.location.pathname || '');

  const normEmail = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    const at = s.lastIndexOf('@');
    if (at < 0) return s;
    let local = s.slice(0, at);
    let domain = s.slice(at + 1);
    if (domain === 'googlemail.com') domain = 'gmail.com';
    if (domain !== 'gmail.com') return s;
    local = local.split('+')[0].replace(/\./g, '');
    return `${local}@${domain}`;
  };

  const isVis = (el) => {
    if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true') return false;
    const rects = el.getClientRects();
    if (!rects || !rects.length) return false;
    const r = rects[0];
    if (r.width < 2 || r.height < 2) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const clickOnce = (el, cooldownMs = 3500) => {
    if (!el) return false;
    if (el.__foogleClickedAt && now - el.__foogleClickedAt < cooldownMs) return false;
    el.__foogleClickedAt = now;
    el.click();
    return true;
  };

  const setNativeValue = (input, val) => {
    const proto = Object.getPrototypeOf(input);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc?.set) desc.set.call(input, val);
    else input.value = val;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  if (href.startsWith('http://localhost:51121') || pathName.includes('oauth-callback')) {
    return { step: 'callback', url: href };
  }

  // 0) 未登录识别：落到输账号邮箱页说明当前槽位无有效登录态
  const idInput = document.querySelector('input#identifierId, input[name="identifier"]');
  if (idInput && isVis(idInput) && !/challenge\//.test(href)) {
    return { step: 'need_login', url: href };
  }

  // 1) 重验证门优先处理（绝不在密码/验证码页误点通用按钮）
  if (/challenge\/pwd/.test(href)) {
    if (!password) return { step: 'error', detail: '重验证门：账号未保存密码' };
    const pwInput = [...document.querySelectorAll('input[type="password"], input[name="Passwd"]')].find(isVis);
    if (!pwInput) return { step: 'wait_pwd_dom', url: href };
    if (pwInput.__foogleSubmittedAt && now - pwInput.__foogleSubmittedAt < 5000) {
      return { step: 'wait_pwd_nav', url: href };
    }
    setNativeValue(pwInput, password);
    const nextBtn =
      [document.querySelector('#passwordNext button'), document.querySelector('#passwordNext'), ...document.querySelectorAll('button, [role="button"]')]
        .filter(Boolean)
        .find((b) => isVis(b) && /^(next|下一步|继续|continue)$/i.test((b.innerText || b.textContent || '').trim()));
    if (nextBtn) {
      pwInput.__foogleSubmittedAt = now;
      nextBtn.click();
      return { step: 'pwd_submitted', url: href };
    }
    return { step: 'wait_pwd_btn', url: href };
  }

  if (/challenge\/(totp|otp)/.test(href)) {
    if (!totpCode) return { step: 'error', detail: '重验证门：触发 TOTP 但账号未保存 2FA 密钥' };
    const otpInput = [
      ...document.querySelectorAll('input[name="totpPin"], input[autocomplete="one-time-code"], input[type="tel"], input[inputmode="numeric"], input[type="text"]')
    ].find(isVis);
    if (!otpInput) return { step: 'wait_totp_dom', url: href };
    if (otpInput.__foogleSubmittedCode === totpCode && now - (otpInput.__foogleSubmittedAt || 0) < 6000) {
      return { step: 'wait_totp_nav', url: href };
    }
    setNativeValue(otpInput, totpCode);
    const nextBtn =
      [document.querySelector('#totpNext button'), document.querySelector('#totpNext'), ...document.querySelectorAll('button, [role="button"]')]
        .filter(Boolean)
        .find((b) => isVis(b) && /^(next|verify|下一步|验证|继续)$/i.test((b.innerText || b.textContent || '').trim()));
    if (nextBtn) {
      otpInput.__foogleSubmittedCode = totpCode;
      otpInput.__foogleSubmittedAt = now;
      nextBtn.click();
      return { step: 'totp_submitted', url: href };
    }
    return { step: 'wait_totp_btn', url: href };
  }

  if (/challenge\/selection/.test(href)) {
    const typeHit = document.querySelector('[data-challengetype="6"][role="link"], [data-challengetype="6"]');
    if (typeHit && isVis(typeHit) && clickOnce(typeHit, 6000)) {
      return { step: 'pick_totp_method', url: href };
    }
    const cands = [
      ...document.querySelectorAll('li, [role="link"], [role="button"], button')
    ].filter(Boolean);
    const hit = cands.find((el) => isVis(el) && /authenticator|身份验证器|認証システム/i.test(el.innerText || el.textContent || ''));
    if (hit && clickOnce(hit, 6000)) {
      return { step: 'pick_totp_method', url: href };
    }
    return { step: 'wait_selection', url: href };
  }

  if (/challenge\/(dp|pk|sk|az|ipp|bc)/.test(href)) {
    const tryCands = [
      document.querySelector('[data-action="selectchallenge"]'),
      ...document.querySelectorAll('button, [role="button"], [role="link"]')
    ].filter(Boolean);
    const sw = tryCands.find((el) => isVis(el) && /^(try another way|试试其他方式|改用其他方式|其他验证方式)$/i.test((el.innerText || el.textContent || '').trim()));
    if (sw && clickOnce(sw, 6000)) {
      return { step: 'try_another_way', url: href };
    }
  }

  if (/challenge\//.test(href) && !/oauth|signin\/oauth|challenge\/(oauth|idv|selector|selection)/.test(href)) {
    const kind = href.match(/challenge\/[a-z]+/i)?.[0] || 'challenge';
    return { step: 'unsupported_challenge', detail: `遇到不支持的重验证类型: ${kind}`, url: href };
  }

  // 防御：页面上若仍有可见密码框（URL 尚未切完），绝不盲点同意按钮
  if ([...document.querySelectorAll('input[type="password"]')].some(isVis)) {
    return { step: 'wait_reauth', url: href };
  }

  // 2) 经典 HTML 表单批准按钮（#submit_approve_access）——最直接的最终授权提交点
  //    链式代理下 Google batchexecute RTT 常达 5~7s，防抖设 12s 杜绝重复发 qu7pO RPC
  const approveBtn = document.querySelector('#submit_approve_access');
  if (approveBtn && isVis(approveBtn)) {
    if (clickOnce(approveBtn, 12000)) {
      return { step: 'approve_submit', detail: '#submit_approve_access', url: href };
    }
    return { step: 'wait_approve_redirect', url: href };
  }

  // 3) 账号选择器页（支持 Gmail 点号规范化匹配；12s 防抖杜绝重复发 umJEY RPC）
  const want = normEmail(email);
  if (want) {
    const idNodes = [...document.querySelectorAll('[data-identifier], [data-email]')];
    for (const node of idNodes) {
      const raw = node.getAttribute('data-identifier') || node.getAttribute('data-email') || '';
      if (normEmail(raw) === want) {
        const clickable = node.closest('li, [role="link"], [role="button"], div[tabindex]') || node;
        if (isVis(clickable)) {
          if (clickOnce(clickable, 12000)) {
            return { step: 'account_pick', detail: raw, url: href };
          }
          return { step: 'wait_account_pick', url: href };
        }
      }
    }
  }

  // 4) 新版 OAuth 同意页按钮（Continue / Allow / 继续 / 允许 + 多语兜底）
  const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(isVis);
  const consentRe = /^(continue|allow|继续|允许|授权|confirm|确认|tiếp tục|cho phép)$/i;
  for (const btn of buttons) {
    const label = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
    if (consentRe.test(label)) {
      if (clickOnce(btn, 12000)) {
        return { step: 'consent_click', detail: label, url: href };
      }
      return { step: 'wait_consent_nav', url: href };
    }
  }

  // 5) 未验证应用警告（Advanced → Go to ...）
  const links = [...document.querySelectorAll('a, button, [role="link"], [role="button"]')].filter(isVis);
  const goUnsafe = links.find((el) => /^(go to |前往)/i.test((el.innerText || el.textContent || '').trim()));
  if (goUnsafe && clickOnce(goUnsafe, 3500)) {
    return { step: 'unsafe_proceed', url: href };
  }
  const adv = links.find((el) => /^(advanced|高级)$/i.test((el.innerText || el.textContent || '').trim()));
  if (adv && clickOnce(adv, 3500)) {
    return { step: 'advanced_open', url: href };
  }

  return { step: 'idle', url: href };
}

/**
 * 在已登录会话的 page 上跑完整授权流（纯 JS 页面驱动 + 本地截获回调 + 全程调用遥测）。
 * @returns {Promise<{ok:boolean, detail:string, refreshToken?:string, needLogin?:boolean, telemetry?:object}>}
 */
export async function authorizeAntigravity(account, page, { timeoutMs = 90000, authuser, exchange = exchangeCode, verifyEmail = verifyTokenEmail } = {}) {
  const startedAt = Date.now();
  const state = crypto.randomBytes(12).toString('hex');
  const authUrl = buildAuthUrl(state, { authuser, loginHint: account.email, hl: 'en' });

  /* ---------------- 全链路调用统计器 ---------------- */
  const tel = {
    startedAt,
    authuser: authuser ?? null,
    browserRequests: 0,
    byHost: {},
    byType: {},
    statuses: { '2xx': 0, '3xx': 0, '4xx_5xx': 0, intercepted: 0 },
    oauthPosts: [],
    jsActions: [],
    hops: [],
    nodeCalls: []
  };
  const elapsed = () => Date.now() - startedAt;
  const addHop = (kind, detail) => {
    if (tel.hops.length < 60) tel.hops.push({ atMs: elapsed(), kind, detail: String(detail || '').slice(0, 180) });
  };

  /* ---------------- 回调即时唤醒（route + request + nav 三保险） ---------------- */
  let captured = null;
  let resolveCaptured = null;
  const capturedPromise = new Promise((resolve) => {
    resolveCaptured = resolve;
  });
  const recordCapture = (hit, source) => {
    if (!hit || captured) return;
    captured = hit;
    addHop('callback_captured', `${source} (${hit.code ? 'code_ok' : hit.error || 'empty'})`);
    resolveCaptured(hit);
  };

  const onReq = (req) => {
    const url = req.url();
    tel.browserRequests++;
    try {
      const u = new URL(url);
      tel.byHost[u.host] = (tel.byHost[u.host] || 0) + 1;
    } catch { /* ignore */ }
    const rt = typeof req.resourceType === 'function' ? req.resourceType() : 'other';
    tel.byType[rt] = (tel.byType[rt] || 0) + 1;

    if (typeof req.method === 'function' && req.method() === 'POST' && /accounts\.google\.com/.test(url)) {
      const post = typeof req.postData === 'function' ? req.postData() : '';
      tel.oauthPosts.push({
        atMs: elapsed(),
        url: sanitizeUrl(url),
        summary: summarizePostBody(url, post)
      });
    }
    const hit = extractCode(url);
    if (hit) recordCapture(hit, 'request');
  };

  const onResp = (resp) => {
    try {
      const st = resp.status();
      if (st >= 200 && st < 300) tel.statuses['2xx']++;
      else if (st >= 300 && st < 400) {
        tel.statuses['3xx']++;
        const url = resp.url();
        if (/accounts\.google\.com/.test(url)) {
          const loc = resp.headers?.()?.location || '';
          if (loc) {
            addHop('redirect_3xx', `${st} ${sanitizeUrl(url)} -> ${sanitizeUrl(loc)}`);
            const hit = extractCode(loc);
            if (hit) recordCapture(hit, '302_location');
          }
        }
      } else if (st >= 400) tel.statuses['4xx_5xx']++;
    } catch { /* ignore */ }
  };

  const onNav = (frame) => {
    try {
      if (typeof page.mainFrame === 'function' && frame !== page.mainFrame()) return;
      const hit = extractCode(frame.url());
      if (hit) recordCapture(hit, 'framenavigated');
    } catch { /* ignore */ }
  };

  // 核心修复：拦截 localhost:51121 回调，毫秒级直接回 200，绝不让远端浏览器走代理死等连接超时
  let routeInstalled = false;
  const routePattern = 'http://localhost:51121/**';
  const routeHandler = async (route) => {
    const reqUrl = route.request().url();
    const hit = extractCode(reqUrl);
    tel.statuses.intercepted++;
    if (hit) recordCapture(hit, 'route_intercept');
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: CALLBACK_HTML
    }).catch(() => {});
  };

  if (typeof page.route === 'function') {
    try {
      await page.route(routePattern, routeHandler);
      routeInstalled = true;
    } catch { /* mock page 无 route 时由 onReq 兜底 */ }
  }
  if (typeof page.on === 'function') {
    page.on('request', onReq);
    page.on('response', onResp);
    page.on('framenavigated', onNav);
  }

  const finalizeTelemetry = (outcome) => {
    const totalMs = elapsed();
    const trace = {
      account: account.email,
      outcome,
      totalMs,
      authuser: tel.authuser,
      browserRequests: tel.browserRequests,
      byHost: tel.byHost,
      byType: tel.byType,
      statuses: tel.statuses,
      jsActions: tel.jsActions,
      oauthPosts: tel.oauthPosts,
      nodeCalls: tel.nodeCalls,
      hops: tel.hops
    };
    const traceFile = saveTraceArtifact(account, trace);
    const hostBrief = Object.entries(tel.byHost)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([h, n]) => `${h}:${n}`)
      .join(', ');
    const nodeBrief = tel.nodeCalls.map((c) => `${c.name}=${c.status}(${c.ms}ms)`).join(', ');
    const actBrief = tel.jsActions.length ? tel.jsActions.join('→') : '直通';
    logger.info(
      `[${account.email}] 反重力授权调用统计: 总耗时 ${(totalMs / 1000).toFixed(2)}s | 浏览器请求 ${tel.browserRequests} 次${hostBrief ? ` [${hostBrief}]` : ''} · OAuth提交 ${tel.oauthPosts.length} 次 · 协议调用 ${tel.nodeCalls.length} 次${nodeBrief ? ` [${nodeBrief}]` : ''} | JS动作: ${actBrief}${traceFile ? ` | 轨迹: ${traceFile}` : ''}`
    );
    return {
      totalMs,
      browserRequests: tel.browserRequests,
      oauthPosts: tel.oauthPosts.length,
      nodeCalls: tel.nodeCalls,
      jsActions: tel.jsActions,
      traceFile
    };
  };

  try {
    addHop('goto_auth', sanitizeUrl(authUrl));
    // 导航本身也与 capturedPromise 竞速：若 Google 直接 302 到回调，route 截获后当场放行
    await Promise.race([
      page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => {
        if (!captured) throw e;
      }),
      capturedPromise
    ]);
    logger.dim(`[${account.email}] 反重力授权页已打开（纯 JS 驱动中）…`);

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !captured) {
      const directHit = extractCode(page.url());
      if (directHit) {
        recordCapture(directHit, 'page_url');
        break;
      }

      let totpCode = '';
      if (account.totp && /challenge\/(totp|otp)/.test(page.url())) {
        try { totpCode = String(totp(account.totp)); } catch { /* ignore */ }
      }

      // 单次纯 JS evaluate，同时与 capturedPromise 竞速——导航途中绝不被卡住
      const stepRes = await Promise.race([
        page.evaluate(inPageOAuthDriver, {
          email: account.email,
          password: account.password || '',
          totpCode
        }).catch(() => ({ step: 'navigating' })),
        capturedPromise.then(() => ({ step: 'captured' }))
      ]);

      if (captured || stepRes?.step === 'captured') break;

      if (stepRes?.step === 'need_login') {
        addHop('need_login', stepRes.url);
        const stats = finalizeTelemetry('need_login');
        return { ok: false, needLogin: true, detail: '当前浏览器槽位未登录该账号', telemetry: stats };
      }
      if (stepRes?.step === 'error' || stepRes?.step === 'unsupported_challenge') {
        addHop(stepRes.step, stepRes.detail);
        const stats = finalizeTelemetry(stepRes.step);
        return { ok: false, detail: stepRes.detail, telemetry: stats };
      }

      const acted = ['account_pick', 'consent_click', 'approve_submit', 'pwd_submitted', 'totp_submitted', 'pick_totp_method', 'unsafe_proceed', 'advanced_open'].includes(stepRes?.step);
      if (acted) {
        const tag = stepRes.detail ? `${stepRes.step}(${stepRes.detail})` : stepRes.step;
        tel.jsActions.push(tag);
        addHop('js_action', tag);
        logger.dim(`  [${account.email}] JS 驱动: ${tag}`);
      }

      // 回调一旦到达立即 0ms 唤醒，不再睡满整拍
      await Promise.race([capturedPromise, SLEEP(acted ? 320 : 180)]);
    }

    if (!captured) {
      await shot(page, account, 'agy-oauth-stuck');
      const stats = finalizeTelemetry('timeout');
      return { ok: false, detail: '授权流程超时：未等到 localhost 回调（截图已存 artifacts）', telemetry: stats };
    }
    if (captured.error) {
      const stats = finalizeTelemetry(`oauth_error:${captured.error}`);
      return { ok: false, detail: `Google 拒绝授权: ${captured.error}`, telemetry: stats };
    }
    if (!captured.code) {
      const stats = finalizeTelemetry('no_code');
      return { ok: false, detail: '回调到达但无 code 参数', telemetry: stats };
    }
    if (captured.state && captured.state !== state) {
      const stats = finalizeTelemetry('state_mismatch');
      return { ok: false, detail: 'state 校验失败（疑似串会话）', telemetry: stats };
    }

    logger.dim(`[${account.email}] 回调已秒截（${elapsed()}ms），走链式隧道换 token…`);
    const tEx = Date.now();
    const tok = await exchange(captured.code, account).catch((e) => ({
      ok: false,
      status: 0,
      ms: Date.now() - tEx,
      detail: `token 交换连接异常: ${e.message}`
    }));
    tel.nodeCalls.push({ name: 'token', status: tok.status || (tok.ok ? 200 : 0), ms: tok.ms ?? (Date.now() - tEx) });
    addHop('token_exchange', `status=${tok.status || 0} ms=${tok.ms ?? 0}`);
    if (!tok.ok) {
      const stats = finalizeTelemetry('token_exchange_failed');
      return { ok: false, detail: tok.detail, telemetry: stats };
    }
    if (!tok.refreshToken) {
      const stats = finalizeTelemetry('missing_refresh_token');
      return { ok: false, detail: 'token 交换成功但无 refresh_token（prompt=consent 应保证有）', telemetry: stats };
    }

    /* 串号兜底（容器多签命门）：用 access_token 调 userinfo 验明正身，邮箱不符=拒存 */
    const ver = await verifyEmail(tok.accessToken, account).catch(() => ({ ok: false, status: 0, ms: 0 }));
    tel.nodeCalls.push({ name: 'userinfo', status: ver.status || 0, ms: ver.ms ?? 0 });
    addHop('userinfo_verify', `status=${ver.status || 0} ms=${ver.ms ?? 0}`);
    if (ver.ok && ver.email && !sameGoogleAccount(ver.email, account.email)) {
      logger.warn(`[${account.email}] 授权串号！RT 归属 ${ver.email}，已拒存`);
      const stats = finalizeTelemetry('account_mismatch');
      return {
        ok: false,
        detail: `授权串号：凭证归属 ${ver.email} 而非本号，已拒存（authuser=${authuser ?? 'default'} 未生效）`,
        telemetry: stats
      };
    }
    if (!ver.ok) logger.dim(`[${account.email}] userinfo 反查失败（不影响入库）: ${ver.error || ver.status}`);

    const stats = finalizeTelemetry('ok');
    return {
      ok: true,
      detail: `反重力授权成功（${(stats.totalMs / 1000).toFixed(1)}s，请求 ${stats.browserRequests}+${stats.nodeCalls.length} 次）`,
      refreshToken: tok.refreshToken,
      telemetry: stats
    };
  } finally {
    if (typeof page.off === 'function') {
      page.off('request', onReq);
      page.off('response', onResp);
      page.off('framenavigated', onNav);
    }
    if (routeInstalled && typeof page.unroute === 'function') {
      await page.unroute(routePattern, routeHandler).catch(() => {});
    }
  }
}

export { AGY_REDIRECT_URI };
