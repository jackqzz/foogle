/**
 * Google 二维码挑战 → 短信验证 降级器（qr-sms-helper-edge v1.1.0 的模块化重写）
 *
 * 分层设计（L0 为主，L1 兜底）：
 *
 *   L0  HTTP 侧通道
 *       context.request（共享 cookie，Playwright 的网络栈，不发 sec-ch-ua*）
 *       显式带 iPad UA + accept-language → begin 页 → 提 token → batchexecute ×2
 *       特点：没有 JS 环境，Worker / navigator / UA-CH 三处一致性问题一个都不存在。
 *
 *   L1  浏览器内通道
 *       CDP Emulation.setUserAgentOverride（UA 头 + navigator + Worker 一起变）
 *       + 页面内 fetch 跑同一套 RPC（完整浏览器指纹 + cookie）
 *       特点：兜 L0 失败；代价是 Worker 里 navigator.platform 仍是 Win32 等残余（见 docs）。
 *
 * 跳转与还原策略（对应评估里的 E2 / E3）：
 *   smsOpenUa    desktop | mobile | auto   降级成功后用什么身份打开短信页
 *   holdEnvUntil navigate | verifyEnd      移动端环境还原时机
 *
 * 原扩展靠 DNR 改头 + content script + service worker 三层，都绑在扩展生命周期上；
 * 这里全部搬进 Playwright，cookie 用 context 自带，不需要导出、不需要装扩展。
 */

import { config } from '../config.js';
import { logger } from '../util/log.js';
import { sleep, pageText, shot, dumpDom } from './common.js';

export const IPAD_MINI_UA =
  'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
export const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const QR_LINK_RE = /g\.co\/verify\/[A-Za-z0-9_-]+/;
const BEGIN_PATH_RE = /devicephoneverification\/begin\?[^"'\s<>]+/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const DEFAULT_ORIGIN = 'https://accounts.google.com';

/** 内部 RPC 名与成功标记全部外置：Google 发版时只改配置，不动代码 */
export const DEFAULT_RPC = {
  init: 'MypxBd', // source-path=/devicephoneverification/initiate
  modac: 'YDtwf', // source-path=/devicephoneverification/modacintro
  okMark: '[3,null,4]'
};

const mask = (v) => (!v ? '' : v.length <= 8 ? '***' : `${v.slice(0, 4)}***${v.slice(-3)}`);

function rpcConf(override) {
  const fromCfg = config.login?.qrDowngrade?.rpc || {};
  return { ...DEFAULT_RPC, ...fromCfg, ...(override || {}) };
}

function unescapeHtml(s) {
  return String(s)
    .replace(/\\u003d/g, '=')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&')
    .replace(/(&quot;|").*$/, '');
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：URL / token / 判定 / 分层决策（全部可单测）
 * ------------------------------------------------------------------ */

/** 当前是不是二维码挑战页（qrcode 路径，或页面里出现 g.co/verify 链接） */
export function isQrChallengeUrl(url = '') {
  try {
    const u = new URL(url);
    if (!/(^|\.)accounts\.google\.com$/.test(u.hostname)) return false;
    return /qrcode/i.test(u.pathname + u.search);
  } catch {
    return false;
  }
}

/* token 穷举提取（2026-12-08 移植上游 v2.4 Dgkncn/google-qr-sms-auto-helper）：
   转义形态/URL参数/ds数据块全覆盖——上游实证这是降级链存活的决定性差异，
   我方旧版只有 2 个 tl 模式，提不到就 null 混过去 = 慢性死亡 */
export function extractTokens(html = '', pageUrl = '') {
  let at = '', dsh = '', tl = '';
  const atPats = [/"SNlM0e"\s*:\s*"([^"]+)"/, /SNlM0e\\x22:\\x22([^\\]+)/];
  for (const p of atPats) { const m = html.match(p); if (m?.[1]) { at = m[1]; break; } }
  if (!at) at = html.match(/"SNlM0e":"([^"]+)"/)?.[1] || '';

  const dshPats = [/"Qzxixc"\s*:\s*"([^"]+)"/, /Qzxixc\\x22:\\x22([^\\]+)/, /dsh=([A-Za-z0-9_.-]{10,})/];
  for (const p of dshPats) { const m = html.match(p); if (m?.[1]) { dsh = m[1]; break; } }
  if (!dsh) dsh = html.match(/"Qzxixc":"([^"]+)"/)?.[1] || '';

  const tlPats = [
    /key:\s*['"]ds:0['"][^\}]*data:\s*\[\s*"([^"]+)"/,
    /"tl"\s*:\s*"([^"]{5,})"/,
    /tl\\x22:\\x22([^\\]{5,}?)\\x22/,
    /ADG-[A-Za-z0-9_-]+/,
    /AF_initDataCallback\(\{[^}]*key:\s*'ds:0'[^}]*data:\s*\[\s*"([^"]+)"/
  ];
  for (const p of tlPats) { const m = html.match(p); if (m) { tl = m[1] || m[0]; break; } }
  if (!tl) {
    const urls = html.match(/tl=([A-Za-z0-9_.-]{5,})/g);
    if (urls?.length) tl = urls[0].replace('tl=', '');
  }
  if (!tl) {
    const blocks = html.matchAll(/data:\s*\[\s*"([^"]{10,})"\s*\]/g);
    for (const dm of blocks) {
      if (dm[1] && !dm[1].includes(' ') && dm[1].length < 100) { tl = dm[1]; break; }
    }
  }
  /* URL 补充提取（上游 handleDowngrade 语义）：begin 页 URL 自身的 tl/dsh 参数 +
     挑战页 continue 参数里嵌套的 tl——旧版完全不看 URL，丢了一大半提取面 */
  if ((!tl || !dsh) && pageUrl) {
    try {
      const u = new URL(pageUrl);
      if (!tl) { const p = u.searchParams.get('tl'); if (p) tl = p; }
      if (!dsh) { const p = u.searchParams.get('dsh'); if (p) dsh = p; }
      if (!tl) {
        const cont = u.searchParams.get('continue') || '';
        const cm = cont.match(/[?&]tl=([^&]+)/);
        if (cm) tl = decodeURIComponent(cm[1]);
      }
    } catch { /* URL 解析失败不影响 HTML 提取结果 */ }
  }
  return { at, dsh, tl };
}

/** 从一段 HTML / innerText 里捞出 begin URL */
export function findBeginUrl(html = '', origin = DEFAULT_ORIGIN) {
  const m = String(html).match(BEGIN_PATH_RE);
  if (!m) return '';
  const path = unescapeHtml(m[0]);
  return path.startsWith('http') ? path : `${origin}/${path}`;
}

/**
 * 降级成功后要跳去哪：把 /challenge/iap/qrcode 换回 /challenge/iap，
 * 清掉旧的 idv_xdevice，再追加 idv_xdevice=1（等同扩展 content.js 的收尾）。
 */
export function computeNextUrl(currentUrl = '') {
  try {
    const u = new URL(currentUrl);
    const cont = u.searchParams.get('continue') || '';
    if (cont.startsWith('https://accounts.google.com/uplevelingstep/')) {
      let next = cont.replace(/&idv_xdevice=[^&]*/g, '');
      next = next.replace(/([?&])authuser(&|$)/, '$1authuser=0$2');
      return `${next}&idv_xdevice=1`;
    }
    let next = u.toString().replace('/challenge/iap/qrcode', '/challenge/iap');
    if (next === u.toString()) next = u.toString().replace(/\/qrcode(\?|$)/, '$1');
    next = next.replace(/&idv_xdevice=[^&]*/g, '');
    return `${next}${next.includes('?') ? '&' : '?'}idv_xdevice=1`;
  } catch {
    return '';
  }
}

/**
 * L0 失败后要不要走 L1。
 * transport=http 时永不 L1；transport=browser 时直接 L1（skipL0）。
 */
export function decideTransport({ transport = 'auto', l0Ok = false, l0Error = '' } = {}) {
  const mode = String(transport || 'auto').toLowerCase();
  if (mode === 'http') {
    return { runL0: true, runL1: false, reason: 'transport=http 强制纯 HTTP' };
  }
  if (mode === 'browser') {
    return { runL0: false, runL1: true, reason: 'transport=browser 跳过 L0' };
  }
  if (l0Ok) return { runL0: true, runL1: false, reason: 'L0 已成功，不需要 L1' };
  return { runL0: true, runL1: true, reason: `L0 未成功（${l0Error || '未降级'}），切 L1 兜底` };
}

/**
 * E2：短信页用哪种身份打开。
 * auto = 先桌面，被弹回扫码再转移动端。
 */
export function planSmsOpen({ smsOpenUa = 'auto', bounced = false, mobileEnvActive = false } = {}) {
  const mode = String(smsOpenUa || 'auto').toLowerCase();
  if (mode === 'desktop') return 'desktop';
  if (mode === 'mobile') return 'mobile';
  if (bounced) return 'mobile';
  return mobileEnvActive ? 'mobile' : 'desktop';
}

/* ------------------------------------------------------------------ *
 * L0：HTTP 侧通道
 * ------------------------------------------------------------------ */

/**
 * L0 的请求头契约：iPad UA + accept-language，且不带任何 sec-ch-ua*。
 * Playwright 的 APIRequestContext 本身就不发 UA-CH（实测），所以这里只需补 UA；
 * 显式声明是为了「L0 契约」可读、可断言，而不是依赖实现细节。
 */
function httpHeaders(ua = IPAD_MINI_UA, acceptLanguage = 'zh-CN,zh;q=0.9', extra = {}) {
  return { 'user-agent': ua, 'accept-language': acceptLanguage, ...extra };
}

function makeHttpClient(request, origin, rpc, headers = {}) {
  const H = { ...headers };
  const post = async (rpcid, payload, sourcePath, at, tl) => {
    // 2026-12 实测：initiate 页已不再下发 ds:0 / ADG- 形式的 TL，
    // 且不带 tl 调用 batchexecute 仍被路由接受（返回业务错误码而非 400），
    // 所以 tl 降级为可选参数。
    const tlQs = tl ? `&tl=${encodeURIComponent(tl)}` : '';
    const url =
      `${origin}/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute` +
      `?rpcids=${rpcid}&source-path=${encodeURIComponent(sourcePath)}` +
      `&hl=en${tlQs}&rt=c`;
    const fReq = JSON.stringify([[[rpcid, JSON.stringify(payload), null, 'generic']]]);
    const resp = await request.post(url, {
      form: { 'f.req': fReq, at },
      headers: {
        ...H,
        'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'x-same-domain': '1'
      },
      timeout: 30000,
      failOnStatusCode: false
    });
    const text = await resp.text().catch(() => '');
    return { status: resp.status(), text };
  };
  const get = async (url, { timeout = 25000 } = {}) => {
    const resp = await request.get(url, { headers: H, timeout, failOnStatusCode: false });
    const text = await resp.text().catch(() => '');
    return { status: resp.status(), url: resp.url(), text };
  };
  return { get, post };
}

/**
 * L0 核心流程，不碰 page：给定 QR 链接或 begin URL，输出 rid / 是否降级成功。
 * @param {{request: any, origin?: string, qrUrl: string, qrHtml?: string, rpc?: object, log?: Function}} opts
 */
export async function runDowngradeFlow({
  request,
  origin = DEFAULT_ORIGIN,
  qrUrl,
  qrHtml = '',
  rpc,
  ua = IPAD_MINI_UA,
  acceptLanguage = 'zh-CN,zh;q=0.9',
  log = () => {}
}) {
  if (!qrUrl && !qrHtml) throw new Error('需要 qrUrl 或 qrHtml');
  const cfg = rpcConf(rpc);
  /* UA 分轨（2026-12-08 移植上游 v2.4）：devicephoneverification/* 走 iPhone UA
     （上游 DNR 规则实证 iPad 打 challenge/upleveling、iPhone 打 devicephoneverification），
     begin 页属 devicephoneverification 域——整套 L0 全用 IPHONE_UA */
  const { get, post } = makeHttpClient(
    request, origin, cfg, httpHeaders(IPHONE_UA, acceptLanguage)
  );

  let beginUrl = '';
  if (qrHtml && !/devicephoneverification\/begin/.test(qrHtml)) beginUrl = findBeginUrl(qrHtml, origin);

  // 1) 短链展开 / 直接取 begin 页
  let pageHtml = qrHtml;
  if (!beginUrl) {
    const raw = String(qrUrl || '');
    if (/devicephoneverification\/begin/.test(raw)) {
      beginUrl = raw.startsWith('http') ? raw : `${origin}/${raw.replace(/^\/+/, '')}`;
    } else if (raw) {
      log(`展开入口链接 ${raw.slice(0, 90)}`);
      const short = await get(raw);
      beginUrl = findBeginUrl(short.text, origin);
      const landed = typeof short.url === 'function' ? short.url() : short.url;
      if (!beginUrl && /devicephoneverification\/begin/.test(landed || '')) beginUrl = landed;
      if (!beginUrl) pageHtml = short.text;
    }
  }

  let beginFinalUrl = '';
  if (beginUrl) {
    log(`拉取 begin 页 ${beginUrl.slice(0, 80)}…`);
    const begin = await get(beginUrl);
    if (begin.status >= 400) throw new Error(`begin 页 HTTP ${begin.status}`);
    pageHtml = begin.text;
    beginFinalUrl = typeof begin.url === 'function' ? begin.url() : (begin.url || '');
  }

  // 2) 提 token——URL 也是提取面（上游 v2.4）：begin 页最终 URL 的 query 里常带 tl/dsh
  const { at, dsh, tl } = extractTokens(pageHtml, beginFinalUrl || beginUrl);
  if (!at || !dsh) {
    throw new Error(
      `未能提取 SNlM0e/Qzxixc（at=${mask(at) || '空'} dsh=${mask(dsh) || '空'}），页面可能需要登录或被风控`
    );
  }
  /* TL 必需化（上游 v2.4 实证语义）：旧版「新版页面不下发 tl 按可选处理」的判断已失效——
     null tl 混进 payload 就是降级链静默死亡的根因。提取不到就硬失败，错误归因清晰 */
  if (!tl) {
    throw new Error('未能提取 TL（已穷举 HTML转义形态/URL参数/continue嵌套/ds数据块）——降级链必须有新鲜 TL');
  }
  log(`token: at=${mask(at)} dsh=${mask(dsh)} tl=${mask(tl)}`);

  // 3) initiate（payload 里 tl 缺失时传 null，服务端接受）
  const init = await post(
    cfg.init,
    [tl || null, dsh, false, null, null, false, null, null, 'browser'],
    '/devicephoneverification/initiate',
    at,
    tl
  );
  log(`${cfg.init} → HTTP ${init.status} (${init.text.length}B)`);
  if (init.status !== 200) throw new Error(`${cfg.init} 调用失败 HTTP ${init.status}: ${init.text.slice(0, 160)}`);

  /* 4) consent → rid（上游 PR#13 实证：2026-12 起 consent 页变 SPA 外壳，UUID 通常拿不到——
        协议变异后的新形态：MypxBd + idv_xdevice=1 已足够降级，rid/YDtwf 降级为可选路径） */
  const consentUrl =
    `${origin}/devicephoneverification/consent?flow=browser&plt&dsh=${encodeURIComponent(dsh)}` +
    `&hl=en${tl ? `&tl=${encodeURIComponent(tl)}` : ''}`;
  const consent = await get(consentUrl);
  const rid = consent.text.match(UUID_RE)?.[0];
  log(rid ? `rid=${rid}` : `consent SPA 外壳无 UUID（预期内，走 MypxBd 单步降级）`);

  // 5) modacintro 仅当 rid 到手才打；MypxBd 成功即视为降级完成（上游实证）
  let yd = { status: 0, text: '' };
  let downgraded = true;
  if (rid) {
    yd = await post(cfg.modac, [null, rid, dsh, 7, null, tl, false], '/devicephoneverification/modacintro', at, tl);
    downgraded = yd.text.includes(cfg.okMark);
    log(`${cfg.modac} → HTTP ${yd.status} 降级${downgraded ? '成功' : '未生效'}`);
  } else {
    log(`${cfg.init} 单步降级完成（consent 无 rid，跳过 ${cfg.modac}）`);
  }

  return {
    ok: downgraded,
    downgraded,
    stage: 'L0',
    rid,
    at,
    dsh,
    tl,
    ydStatus: yd.status,
    ydBody: yd.text,
    initStatus: init.status
  };
}

/**
 * L0 的首选载体：context.request。
 * 实测它本身就不发 sec-ch-ua*，只需补 UA 与 accept-language，cookie 自动跟随 context。
 */
export function httpTransport(context) {
  return context.request;
}

/**
 * L0 的链式代理载体：fresh APIRequestContext 走 ensureRelay 的本地 socks5
 * （一级 upstream → 二级 exit=环境真实出口代理）。
 *
 * 为什么必须走它：① 本机在国内直连 g.co/accounts 不可达（context.request 超时的实病）；
 * ② 协议出口必须与浏览器窗口同 IP——验证流两端 IP 对不上就是风控素材。
 * 有出口代理一律走链；没有（直连环境）回退 context.request。
 */
export async function proxiedHttpTransport(context, { exitProxy = '', upstreamProxy = '' } = {}) {
  const exit = exitProxy || context.__exitProxy || '';
  if (!exit) return { request: context.request, via: 'context-direct', dispose: async () => {} };
  const { ensureRelay } = await import('../chain.js');
  const pw = await import('../pw.js').then((m) => m.loadPlaywright());
  const relay = await ensureRelay(exit, upstreamProxy);
  const factory = pw.request || pw.chromium?.request;
  const request = await factory.newContext({
    proxy: { server: `socks5://127.0.0.1:${relay.port}` },
    ignoreHTTPSErrors: true
  });
  const cookies = await context.cookies().catch(() => []);
  if (cookies.length) await request.addCookies(cookies).catch(() => {});
  return { request, cookies: cookies.length, via: `chain:${relay.port}`, dispose: () => request.dispose().catch(() => {}) };
}

/**
 * L0 的备用载体：完全脱离浏览器的 request context。
 * 浏览器只负责「把 cookie 交出来」，之后所有请求与浏览器无关。
 */
export async function detachedHttpTransport(context, { origin = 'https://accounts.google.com', ua = IPAD_MINI_UA, acceptLanguage = 'zh-CN,zh;q=0.9' } = {}) {
  const pw = await import('../pw.js').then((m) => m.loadPlaywright());
  const factory = pw.request || pw.chromium?.request;
  const request = await factory.newContext({
    extraHTTPHeaders: { 'user-agent': ua, 'accept-language': acceptLanguage }
  });
  const cookies = await context.cookies(origin).catch(() => []);
  if (cookies.length) await request.addCookies(cookies);
  return { request, cookies: cookies.length, dispose: () => request.dispose().catch(() => {}) };
}

/**
 * L2：页面内深度流程——g.co 展开走链式代理（唯一跨域步），
 * 之后 begin/token/initiate/consent/modacintro 全部在 QR 页内同源 fetch
 * （cookie/代理/指纹全部浏览器原生，等价于把插件 content.js+background.js 合进 console）。
 * 适用：L0 独立 request context 走不通（SP 页服务端上下文不一致）时的主路径。
 * @returns {{ok:boolean, downgraded:boolean, stage:'L2', rid?:string, detail:string}}
 */
export async function runFlowInPageDeep(page, context, { qrUrl, origin = DEFAULT_ORIGIN, rpc, ua = IPAD_MINI_UA, log = () => {}, exitProxy = '', upstreamProxy = '' } = {}) {
  const cfg = rpcConf(rpc);
  // 1) 短链展开：页面内 fetch g.co 必被 CORS 掐 → 链式代理 HTTP 只做这一步
  let beginUrl = /devicephoneverification\/begin/.test(qrUrl || '') ? qrUrl : '';
  if (!beginUrl) {
    const tp = await proxiedHttpTransport(context, { exitProxy, upstreamProxy });
    try {
      const s = await tp.request.get(qrUrl, { timeout: 25000, failOnStatusCode: false });
      beginUrl = findBeginUrl(await s.text(), origin);
    } finally {
      await tp.dispose?.();
    }
  }
  if (!beginUrl) return { ok: false, downgraded: false, stage: 'L2', detail: 'g.co 展开未找到 begin URL' };
  log(`L2 begin ${beginUrl.slice(0, 80)}…`);

  // 2) 页面内同源链：begin → tokens → initiate → consent → modacintro
  const out = await page
    .evaluate(
      async (args) => {
        const { beginUrl, initRpc, modacRpc, okMark } = args;
        const get = async (u) => {
          const r = await fetch(u, { credentials: 'include' });
          return { status: r.status, text: await r.text() };
        };
        const post = async (u, body) => {
          const r = await fetch(u, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'x-same-domain': '1' },
            body
          });
          return { status: r.status, text: await r.text() };
        };
        const b = await get(beginUrl);
        if (b.status >= 400) return { error: `begin HTTP ${b.status}` };
        const html = b.text;
        const at = (html.match(/"SNlM0e":"([^"]+)"/) || [])[1] || '';
        const dsh = (html.match(/"Qzxixc":"([^"]+)"/) || [])[1] || '';
        let tl = (html.match(/key:\s*['"]ds:0['"][^}]*data:\["([^"]+)"\]/) || [])[1] || (html.match(/ADG-[A-Za-z0-9_-]+/) || [''])[0];
        if (!at || !dsh) return { error: `token提取失败 at=${Boolean(at)} dsh=${Boolean(dsh)}` };
        const tlQs = tl ? '&tl=' + encodeURIComponent(tl) : '';
        const call = async (rpcid, payload, sp) => {
          const u =
            '/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=' +
            rpcid +
            '&source-path=' +
            encodeURIComponent(sp) +
            '&hl=en' +
            tlQs +
            '&rt=c';
          const body = new URLSearchParams({ 'f.req': JSON.stringify([[[rpcid, JSON.stringify(payload), null, 'generic']]]), at }).toString();
          return post(u, body);
        };
        const init = await call(initRpc, [tl || null, dsh, false, null, null, false, null, null, 'browser'], '/devicephoneverification/initiate');
        if (init.status !== 200) return { error: `${initRpc} HTTP ${init.status}`, initBody: init.text.slice(0, 160) };
        const initErr = init.text.match(/"wrb\.fr","[^"]+",null,null,null,\[(\d+)\]/);
        const consent = await get('/devicephoneverification/consent?flow=browser&plt&dsh=' + encodeURIComponent(dsh) + '&hl=en' + tlQs);
        const rid = (consent.text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [''])[0];
        if (!rid) return { error: 'consent无UUID', initErr: initErr?.[1] || '', consentLen: consent.text.length };
        const yd = await call(modacRpc, [null, rid, dsh, 7, null, tl || null, false], '/devicephoneverification/modacintro');
        return { ok: yd.text.includes(okMark), rid, ydStatus: yd.status, ydBody: yd.text.slice(0, 240) };
      },
      { beginUrl, initRpc: cfg.init, modacRpc: cfg.modac, okMark: cfg.okMark }
    )
    .catch((e) => ({ error: `evaluate: ${String(e?.message || e).slice(0, 160)}` }));

  if (out?.error) return { ok: false, downgraded: false, stage: 'L2', detail: out.error };
  log(`L2 ${cfg.modac} → HTTP ${out.ydStatus} 降级${out.ok ? '成功' : '未生效'}`);
  return { ok: Boolean(out.ok), downgraded: Boolean(out.ok), stage: 'L2', rid: out.rid, detail: out.ok ? 'L2 降级成功' : `modacintro 未生效: ${String(out.ydBody || '').slice(0, 120)}` };
}

/* ------------------------------------------------------------------ *
 * L1：浏览器内通道
 * ------------------------------------------------------------------ */

/** 页面内跑同一套 RPC：走页面上下文，带完整浏览器指纹与 cookie */
export async function runFlowInPage(page, { qrUrl, origin = DEFAULT_ORIGIN, rpc, log = () => {} }) {
  const cfg = rpcConf(rpc);
  const out = await page.evaluate(
    async (args) => {
      const { qrUrl, origin, initRpc, modacRpc, okMark } = args;
      const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
      const get = async (u) => {
        const r = await fetch(u, { credentials: 'include' });
        return { status: r.status, url: r.url, text: await r.text() };
      };
      const post = async (u, body) => {
        const r = await fetch(u, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'x-same-domain': '1'
          },
          body
        });
        return { status: r.status, text: await r.text() };
      };

      let beginUrl = '';
      let html = '';
      if (/devicephoneverification\/begin/.test(qrUrl)) {
        beginUrl = qrUrl;
      } else {
        const s = await get(qrUrl);
        const m = s.text.match(/devicephoneverification\/begin\?[^"'\s<>]+/);
        if (m) {
          beginUrl =
            origin + '/' + m[0].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&').replace(/(&quot;|").*$/, '');
        } else if (/devicephoneverification\/begin/.test(s.url)) {
          beginUrl = s.url;
        } else {
          html = s.text;
        }
      }
      if (beginUrl) {
        const b = await get(beginUrl);
        if (b.status >= 400) return { error: `begin 页 HTTP ${b.status}` };
        html = b.text;
      }

      const at = (html.match(/"SNlM0e":"([^"]+)"/) || [])[1] || '';
      const dsh = (html.match(/"Qzxixc":"([^"]+)"/) || [])[1] || '';
      let tl = (html.match(/key:\s*['"]ds:0['"][^}]*data:\["([^"]+)"\]/) || [])[1] || '';
      if (!tl) tl = (html.match(/ADG-[A-Za-z0-9_-]+/) || [''])[0];
      if (!at || !dsh) {
        return { error: `token 提取失败 at=${Boolean(at)} dsh=${Boolean(dsh)}` };
      }
      const tlQs = tl ? '&tl=' + encodeURIComponent(tl) : '';

      const call = async (rpcid, payload, sourcePath) => {
        const u =
          origin +
          '/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=' +
          rpcid +
          '&source-path=' +
          encodeURIComponent(sourcePath) +
          '&hl=en' +
          tlQs +
          '&rt=c';
        const body = new URLSearchParams({
          'f.req': JSON.stringify([[[rpcid, JSON.stringify(payload), null, 'generic']]]),
          at
        }).toString();
        return post(u, body);
      };

      const init = await call(initRpc, [tl || null, dsh, false, null, null, false, null, null, 'browser'], '/devicephoneverification/initiate');
      if (init.status !== 200) return { error: `${initRpc} HTTP ${init.status}`, initStatus: init.status };

      const consent = await get(
        origin + '/devicephoneverification/consent?flow=browser&plt&dsh=' + encodeURIComponent(dsh) + '&hl=en' + tlQs
      );
      const rid = (consent.text.match(UUID) || [''])[0];
      if (!rid) return { error: 'consent 无 UUID', initStatus: init.status };

      const yd = await call(modacRpc, [null, rid, dsh, 7, null, tl || null, false], '/devicephoneverification/modacintro');
      return {
        ok: yd.text.includes(okMark),
        rid,
        initStatus: init.status,
        ydStatus: yd.status,
        ydBody: yd.text.slice(0, 400),
        via: 'page'
      };
    },
    { qrUrl, origin, initRpc: cfg.init, modacRpc: cfg.modac, okMark: cfg.okMark }
  );

  if (out?.error) throw new Error(`L1: ${out.error}`);
  log(`L1 页面内 RPC → ${cfg.modac} HTTP ${out.ydStatus} 降级${out.ok ? '成功' : '未生效'}`);
  return { ...out, stage: 'L1', downgraded: Boolean(out.ok) };
}

/* ------------------------------------------------------------------ *
 * 移动端环境（L1 用）：CDP 打开，可延迟还原
 * ------------------------------------------------------------------ */

function spoofSource(ua) {
  return `(() => {
  try {
    const UA = ${JSON.stringify(ua)};
    const APP = UA.replace(/^Mozilla\\//, '');
    Object.defineProperty(navigator, 'userAgent', { get: () => UA, configurable: true });
    Object.defineProperty(navigator, 'appVersion', { get: () => APP, configurable: true });
    Object.defineProperty(navigator, 'platform', { get: () => 'iPad', configurable: true });
    Object.defineProperty(navigator, 'vendor', { get: () => 'Apple Computer, Inc.', configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
    Object.defineProperty(navigator, 'standalone', { get: () => false, configurable: true });
  } catch (e) {}
})();`;
}

/**
 * 让 context 在 accounts.google.com / g.co 上表现为 iPad Safari：
 *   - CDP Emulation.setUserAgentOverride：UA 头 + navigator + Worker 一起变
 *   - 注入 navigator 补丁：补 maxTouchPoints / userAgentData（CDP 管不到的两个）
 *   - route：删掉 sec-ch-ua*（iOS 上的 Safari/WKWebView 不发 UA-CH）
 * 返回 handle，restore 幂等。
 */
export async function openMobileWindow(
  context,
  page,
  { ua = IPAD_MINI_UA, acceptLanguage = 'zh-CN,zh;q=0.9', origins = null, reloadOnRestore = true } = {}
) {
  const pattern = origins?.length
    ? new RegExp(`^(${origins.map((o) => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})/`)
    : /^https:\/\/(accounts\.google\.com|g\.co)\//;

  // 记录「进入 route 时的原始请求头」——这就是浏览器实际组好的网络层头，
  // 含 sec-ch-ua*，是判断 UA 覆盖有没有生效的唯一硬证据。
  // 不在 route 之外再开 Fetch.enable：两者会抢同一请求导致页面卡死。
  let lastRequestHeaders = null;
  const handler = async (route) => {
    const raw = { ...route.request().headers() };
    lastRequestHeaders = raw;
    const headers = { ...raw };
    for (const k of Object.keys(headers)) {
      const low = k.toLowerCase();
      if (low.startsWith('sec-ch-ua') || low === 'host' || low === 'content-length' || low === 'user-agent') delete headers[k];
    }
    headers['user-agent'] = ua;
    headers['accept-language'] = acceptLanguage;
    try {
      await route.continue({ headers });
    } catch {
      await route.abort().catch(() => {});
    }
  };

  await context.route(pattern, handler);

  const cdp = await context.newCDPSession(page);
  // Page.enable 必须先开，否则 addScriptToEvaluateOnNewDocument 注册成功但永不执行
  await cdp.send('Page.enable').catch(() => {});
  // 两层都要改：
  //   Emulation 域 → 页面 JS 侧的 navigator.userAgent / platform
  //   Network   域 → 真正发出去的 HTTP 头（含 Service Worker 代理的请求）
  // 只发 Emulation 时，accounts.google.com 的 PWA 若由 SW 代理请求，
  // sec-ch-ua* 仍是桌面 Edge 的值，UA 头与 client hints 自相矛盾 → 降级被拒。
  const iPadMeta = {
    brands: [],           // iOS Safari 不发 UA-CH
    fullVersionList: [],
    fullVersion: '',
    platform: 'iOS',
    platformVersion: '16.6',
    architecture: '',
    model: 'iPad',
    mobile: true,
    bitness: '',
    wow64: false
  };
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: ua,
    acceptLanguage,
    platform: 'iPad',
    userAgentMetadata: iPadMeta
  }).catch(() => {});
  await cdp.send('Network.setUserAgentOverride', {
    userAgent: ua,
    acceptLanguage,
    platform: 'iPad',
    userAgentMetadata: iPadMeta
  }).catch(() => {});
  const { identifier } = await cdp
    .send('Page.addScriptToEvaluateOnNewDocument', { source: spoofSource(ua) })
    .catch(() => ({ identifier: '' }));

  let released = false;
  const restore = async () => {
    if (released) return;
    released = true;
    await context.unroute(pattern, handler).catch(() => {});
    if (identifier) await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
    await cdp.send('Network.setUserAgentOverride', { userAgent: '' }).catch(() => {});
    // 已加载文档里的 navigator 补丁无法撤销（defineProperty 一旦生效就跟着文档活），
    // 只有 reload 让新文档以真实身份重新加载，才算真的还原。
    if (reloadOnRestore !== false && !page.isClosed?.()) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    }
    await cdp.detach().catch(() => {});
  };

  return {
    ua,
    release: restore,
    get released() {
      return released;
    },
    /** 最近一次经过 route 的原始请求头（浏览器实际发出的，非改动后） */
    get lastRequestHeaders() {
      return lastRequestHeaders;
    }
  };
}

/** 兼容旧签名：开环境 → 用完立即还原 */
export async function applyMobileEnv(context, page, opts) {
  const handle = await openMobileWindow(context, page, opts);
  return handle.release;
}

/* ------------------------------------------------------------------ *
 * 页面层：找二维码
 * ------------------------------------------------------------------ */

/** 页面内提二维码：BarcodeDetector 优先，其次 body 文本与 HTML 正则 */
export async function extractQrUrl(page) {
  return page.evaluate(async () => {
    if ('BarcodeDetector' in window) {
      try {
        const detector = new BarcodeDetector({ formats: ['qr_code'] });
        for (const el of Array.from(document.querySelectorAll('img, canvas'))) {
          const w = el.clientWidth || el.width || 0;
          const h = el.clientHeight || el.height || 0;
          if (w < 80 || h < 80) continue;
          try {
            const c = document.createElement('canvas');
            c.width = el.naturalWidth || w || 300;
            c.height = el.naturalHeight || h || 300;
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(el, 0, 0, c.width, c.height);
            const codes = await detector.detect(c);
            if (codes?.length && codes[0].rawValue) return { url: codes[0].rawValue, via: 'barcode' };
          } catch {
            /* 单张图失败继续 */
          }
        }
      } catch {
        /* BarcodeDetector 不可用 */
      }
    }
    const bodyText = document.body?.innerText || '';
    const short = bodyText.match(/g\.co\/verify\/[A-Za-z0-9_-]+/);
    if (short) return { url: `https://${short[0]}`, via: 'text' };
    const html = document.documentElement.innerHTML;
    const m = html.match(/https:\/\/accounts\.google\.com\/devicephoneverification\/begin\?[^"'\s<>]+/);
    if (m) {
      return {
        url: m[0].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&').replace(/(&quot;|").*$/, ''),
        via: 'html'
      };
    }
    return { url: '', via: 'none' };
  });
}

/* ------------------------------------------------------------------ *
 * 对外主入口：L0 → L1 → 跳转 → 还原
 * ------------------------------------------------------------------ */

/**
 * 在已经停在二维码挑战页的 page 上执行一次降级。
 *
 * @returns {Promise<{
 *   ok:boolean, downgraded:boolean, stage:'L0'|'L1'|null, rid?:string, nextUrl?:string,
 *   smsPage?:boolean, smsOpenedWith?:'desktop'|'mobile', bounced?:boolean,
 *   detail:string, finalize:()=>Promise<void>
 * }>}
 */
export async function downgradeQr(page, context, account = {}, opts = {}) {
  const qrCfg = config.login?.qrDowngrade || {};
  const origin = opts.origin || DEFAULT_ORIGIN;
  const transport = opts.transport || qrCfg.transport || 'auto';
  const smsOpenUa = opts.smsOpenUa || qrCfg.smsOpenUa || 'auto';
  const holdEnvUntil = opts.holdEnvUntil || qrCfg.holdEnvUntil || 'verifyEnd';
  const ua = opts.ua || qrCfg.ua || IPAD_MINI_UA;
  const rpc = rpcConf(opts.rpc);
  const log = (m) => logger.dim(`  ${m}`);
  const started = Date.now();

  const noop = async () => {};
  let handle = null; // 移动端环境句柄
  let released = false;
  const finalize = async () => {
    if (released) return;
    released = true;
    if (handle) await handle.release().catch(() => {});
  };
  page.once?.('close', () => {
    finalize().catch(() => {});
  });

  const startUrl = page.url();
  log(`二维码挑战页 ${startUrl.slice(0, 120)}`);

  // ---------- 找二维码 ----------
  let qr = { url: opts.qrUrl || '', via: opts.qrUrl ? 'given' : 'none' };
  if (!qr.url) {
    if (qrCfg.reloadBeforeDecode !== false) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(600);
    }
    qr = await extractQrUrl(page).catch(() => ({ url: '', via: 'none' }));
    if (!qr.url) {
      await sleep(1200);
      qr = await extractQrUrl(page).catch(() => ({ url: '', via: 'none' }));
    }
  }
  if (!qr.url) {
    await shot(page, account, 'qr-not-found');
    await dumpDom(page, account, 'qr-not-found');
    return {
      ok: false,
      downgraded: false,
      stage: null,
      detail: '页面上找不到二维码 / g.co/verify 链接',
      finalize: noop
    };
  }
  log(`二维码来源=${qr.via} → ${qr.url.slice(0, 80)}`);

  // ---------- L0 ----------
  let res = null;
  let l0Error = '';
  const plan = decideTransport({ transport });
  if (plan.runL0) {
    // 协议出口必须=窗口出口（context.__exitProxy 由 openProfile 挂，容器=母号代理）
    const tp = await proxiedHttpTransport(context, { exitProxy: opts.exitProxy || '', upstreamProxy: config.proxy?.upstream || '' });
    try {
      log(`L0 通道=${tp.via}`);
      res = await runDowngradeFlow({ request: tp.request, origin, qrUrl: qr.url, rpc, ua, log });
    } catch (e) {
      l0Error = e.message;
      logger.warn(`  L0 失败: ${e.message}`);
    } finally {
      await tp.dispose?.();
    }
  }

  // ---------- L2：页面内深度链（g.co 走链式，其余同源 fetch 全在页内） ----------
  if (!res?.downgraded) {
    try {
      log('切 L2（页面内同源链）');
      const r2 = await runFlowInPageDeep(page, context, {
        qrUrl: qr.url,
        origin,
        rpc,
        log,
        exitProxy: opts.exitProxy || '',
        upstreamProxy: config.proxy?.upstream || ''
      });
      if (r2.downgraded) res = { ...r2, downgraded: true };
      else l0Error = [l0Error, r2.detail].filter(Boolean).join(' | ');
    } catch (e) {
      l0Error = [l0Error, String(e?.message || e)].filter(Boolean).join(' | ');
      logger.warn(`  L2 失败: ${String(e?.message || e).slice(0, 140)}`);
    }
  }

  // ---------- L1 ----------
  const plan1 = decideTransport({ transport, l0Ok: Boolean(res?.downgraded), l0Error });
  if (plan1.runL1) {
    log(`切 L1（${plan1.reason}）`);
    if (!/accounts\.google\.com/.test(page.url())) {
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
    handle = await openMobileWindow(context, page, { ua, origins: opts.origins });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(600);
    try {
      res = await runFlowInPage(page, { qrUrl: qr.url, origin, rpc, log });
    } catch (e) {
      l0Error = [l0Error, e.message].filter(Boolean).join(' | ');
      logger.warn(`  L1 失败: ${e.message}`);
    }
  }

  if (!res || !res.downgraded) {
    await shot(page, account, 'qr-downgrade-fail');
    if (holdEnvUntil === 'navigate') await finalize();
    return {
      ok: false,
      downgraded: false,
      stage: res?.stage || (plan.runL0 ? 'L0' : null),
      rid: res?.rid,
      detail: `两层都未降级成功: ${l0Error || String(res?.ydBody || '').slice(0, 120) || '未知原因'}`,
      finalize
    };
  }

  // ---------- 跳转（E2：smsOpenUa） ----------
  const nextUrl = computeNextUrl(page.url());
  if (!nextUrl) {
    if (holdEnvUntil === 'navigate') await finalize();
    return {
      ok: true,
      downgraded: true,
      stage: res.stage,
      rid: res.rid,
      detail: '降级成功，但算不出跳转地址',
      finalize
    };
  }

  const openSms = async () => {
    log(`打开 ${nextUrl.slice(0, 120)}`);
    await page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(1000);
    const text = await pageText(page);
    const bounced = /qrcode/i.test(page.url()) || /扫码|scan the QR|二维码.*验证|Use your phone to scan/i.test(text);
    const smsPage = !bounced && /短信|SMS|text message|phone number|手机号|电话号码/i.test(text);
    return { bounced, smsPage };
  };

  let openedWith = 'mobile';
  let env = { bounced: false, smsPage: false };

  const firstPlan = planSmsOpen({ smsOpenUa, bounced: false, mobileEnvActive: Boolean(handle) });
  if (firstPlan === 'desktop') {
    // 先彻底还原成桌面身份再开短信页（E2 的对照组）
    await finalize();
    openedWith = 'desktop';
    env = await openSms();
    // auto：桌面打不开就转移动端重试
    if (!env.smsPage && String(smsOpenUa).toLowerCase() === 'auto') {
      log('桌面身份未进入短信页，转移动端重试');
      handle = await openMobileWindow(context, page, { ua, origins: opts.origins });
      released = false;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(500);
      env = await openSms();
      openedWith = 'mobile';
    }
  } else {
    if (!handle) {
      handle = await openMobileWindow(context, page, { ua, origins: opts.origins });
      released = false;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(500);
    }
    env = await openSms();
  }

  if (holdEnvUntil === 'navigate') await finalize();

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  return {
    ok: true,
    downgraded: true,
    stage: res.stage,
    rid: res.rid,
    nextUrl,
    smsPage: env.smsPage,
    bounced: env.bounced,
    smsOpenedWith: openedWith,
    detail: env.smsPage
      ? `已进入短信验证页（${res.stage}/${openedWith}，${secs}s）`
      : `已跳转但未确认短信页（${res.stage}/${openedWith}${env.bounced ? '，被弹回扫码' : ''}，${secs}s）`,
    finalize
  };
}

/**
 * 采集「浏览器实际发出去的请求头」——这是判断 UA 覆盖有没有生效的唯一硬证据。
 * 用 CDP Network.requestWillBeSentExtraInfo 抓，能看到 sec-ch-ua* 到底还在不在。
 * 注意：会短暂开一次 Network 域，detach 后关闭。
 */
export async function captureRequestHeaders(
  page,
  { url = 'https://accounts.google.com/generate_204', timeoutMs = 8000 } = {}
) {
  let cdp = null;
  const found = [];
  try {
    cdp = await page.context().newCDPSession(page);
    // 用 Fetch 域而不是 Network.requestWillBeSentExtraInfo：
    // 后者在 Edge 上不一定触发，Fetch.requestPaused 的 request.headers 是已经组好的
    // 网络层头（含 sec-ch-ua*），最可靠。
    const onPaused = async (e) => {
      const h = e && e.params && e.params.request && e.params.request.headers;
      if (h && (h['user-agent'] || h['User-Agent'])) found.push(h);
      try {
        await cdp.send('Fetch.continueRequest', { requestId: e.params.requestId });
      } catch {
        /* 已放行 */
      }
    };
    cdp.on('Fetch.requestPaused', onPaused);
    await cdp
      .send('Fetch.enable', {
        patterns: [
          { urlPattern: '*accounts.google.com/*', requestStage: 'Request' },
          { urlPattern: '*g.co/*', requestStage: 'Request' }
        ]
      })
      .catch(() => {});
    await page
      .evaluate((u) => fetch(u, { cache: 'no-store', credentials: 'include' }).catch(() => {}), url)
      .catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !found.length) await sleep(150);
    try {
      cdp.off('Fetch.requestPaused', onPaused);
    } catch {
      /* ignore */
    }
    await cdp.send('Fetch.disable').catch(() => {});
  } catch {
    /* 抓不到就返回 null，不阻断降级 */
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
  const h = found[0] || null;
  if (!h) return null;
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

/** 把请求头压成「便于比对」的摘要：UA + 还在的 sec-ch-ua* + 其余计数 */
export function summarizeHeaders(h) {
  if (!h) return { captured: false };
  const ch = {};
  for (const [k, v] of Object.entries(h)) {
    if (k.startsWith('sec-ch-ua') || k === 'sec-ch-ua') ch[k] = v;
  }
  return {
    captured: true,
    userAgent: h['user-agent'] || '',
    isMobileUA: /iPad|iPhone|Mobile/.test(h['user-agent'] || ''),
    clientHints: ch,
    clientHintCount: Object.keys(ch).length,
    acceptLanguage: h['accept-language'] || ''
  };
}

export default {
  downgradeQr,
  runDowngradeFlow,
  runFlowInPage,
  isQrChallengeUrl,
  computeNextUrl,
  extractTokens,
  extractQrUrl,
  openMobileWindow,
  applyMobileEnv,
  httpTransport,
  detachedHttpTransport,
  decideTransport,
  planSmsOpen,
  captureRequestHeaders,
  summarizeHeaders,
  DEFAULT_RPC,
  IPAD_MINI_UA
};

/**
 * 武装 SMS 通道（逐行对齐 qr-sms-helper-edge 插件——之前只做 idv_xdevice 跳转
 * 是空壳：表单渲染了但后端没有短信验证会话，提交号码必弹 something went wrong / RPC[13]）。
 *
 * 实证的两个硬前提：
 *  1. 移动 UA 是服务端门槛——桌面 UA 展开 g.co 短链直接被导向 devicephoneverification/error，
 *     iPhone UA 才能进真实流程。本函数所有请求走 CDP UA override（iPhone）。
 *  2. 链路：QR 页提取 g.co 短链 → 同源 fetch shorturl（accounts.google.com/shorturl?ns=1&sc=<code>，
 *     规避 g.co 跨域 CORS）→ 提取 begin URL → fetch begin 提取 at/dsh/tl
 *     → RPC MypxBd(initiate) → GET consent 提取 rid(UUID) → RPC YDtwf(modacintro)
 * 武装成功后挑战页 idv_xdevice=1 跳转才是真表单。挑战页本身也要 iPad UA
 * （插件规则1：accounts.google.com 全域 iPad UA）——由调用方保证。
 */
export const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

/* ------------------------------------------------------------------ *
 * 插件 DNR 层的 Playwright 等价物（2026-12-04：不依赖扩展的实现）。
 *
 * qr-sms-helper-edge 的 declarativeNetRequest 干两件事：accounts.google.com 全域
 * 请求 UA 改 iPad + 删除 sec-ch-ua* 头。页面 JS 改不了请求头（forbidden headers），
 * 但 Playwright context.route() 是浏览器自动化层特权——拦每个请求改头，与 DNR 同级
 * 且更强（编程化、按上下文精确作用域，不需要 manifest）。
 *
 * 为什么必须在点 Verify 之前武装：服务端在签发挑战会话（TL 令牌）那一刻就把
 * 状态机绑死在签发分支——桌面 UA 首请求 → QR 分支；移动 UA → uplevelingstep/
 * selection 分支（带 SMS 选项）。签发后再改头是跟服务端锁死的状态机打架
 * （"Something went wrong" 根源——S2 容器实证）。武装时机必须前置。
 *
 * 一致性三件套（缺的每一处都是机器人签名）：
 *   ① route()    线上真头：UA→iPad Safari、删 sec-ch-ua*（Safari 本就不发 CH 头，删=一致）
 *   ② addInitScript  JS 侧 navigator.userAgent/platform/maxTouchPoints/userAgentData
 *   ③ 只作用 accounts.google.com——同插件 DNR 规则的作用域，不误伤其他域
 * ------------------------------------------------------------------ */
export async function armMobileUaRoute(context, { ua = IPAD_UA, log = () => {} } = {}) {
  if (context.__mobileUaArmed) return context.__mobileUaArmed;

  /* 实测修正（2026-12-04，AdsPower CDP 环境，独立测试环境 k1jqgx6y）：
     —— 原实现用 context.route() 改头，两层都失效：
        ① 正则 /(^|\.)accounts\.google\.com/i 匹配不上完整 URL（`https://accounts…` 前面是 `//`，
           既不是行首也不是点），route 从来没拦到一条请求；
        ② 就算改成 /accounts\.google\.com/i 拦住（page.route 实测命中 4 次），
           route.continue({ headers }) 也改不动 user-agent / sec-ch-ua*——这些是浏览器网络栈
           自己生成的头，Playwright 的路由层覆盖不了（实测请求头仍是 Windows + 11 个 CH）。
     —— 真正等价 DNR 的是 Emulation 域：
        Emulation.setUserAgentOverride(+userAgentMetadata) → 请求头 UA 变 iPad Safari，
        CH 自动自洽成 platform="iOS" / mobile=?1 / model="iPad"（不用删，比插件删头更真）；
        setDeviceMetricsOverride(mobile) + setTouchEmulationEnabled 管视口与触控。
     —— 唯一没被 Emulation 覆盖的是 navigator.platform / maxTouchPoints / userAgentData，
        由 addInitScript 补齐（context 级，对之后所有新文档生效）。
     注意 Emulation 是 per-page 的，必须在新 tab 导航前 apply；
     调用方可显式 `context.__mobileUaApply?.(page)`，这里也挂了 page 事件兜底。 */
  await context.addInitScript(
    ({ ua: u }) => {
      try {
        Object.defineProperty(navigator, 'userAgent', { get: () => u, configurable: true });
        Object.defineProperty(navigator, 'platform', { get: () => 'iPad', configurable: true });
        Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
        Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
        Object.defineProperty(navigator, 'vendor', { get: () => 'Apple Computer, Inc.', configurable: true });
      } catch {}
    },
    { ua }
  ).catch(() => {});

  const apply = async (page) => {
    if (!page || page.__mobileUaApplied) return;
    page.__mobileUaApplied = true;
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: ua,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        platform: 'iPad',
        userAgentMetadata: {
          brands: [],
          fullVersion: '',
          fullVersionList: [],
          platform: 'iOS',
          platformVersion: '16.6',
          architecture: '',
          model: 'iPad',
          mobile: true,
          bitness: '',
          wow64: false,
          formFactors: []
        }
      });
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 1366,
        deviceScaleFactor: 2,
        mobile: true
      });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      page.__mobileUaCdp = cdp;
    } catch (e) {
      page.__mobileUaApplied = false;
      log(`移动身份注入失败: ${String(e.message || e).slice(0, 80)}`);
    }
  };
  for (const p of context.pages()) await apply(p).catch(() => {});
  const onPage = (p) => {
    apply(p).catch(() => {});
  };
  context.on('page', onPage);
  context.__mobileUaApply = apply;

  context.__mobileUaArmed = async () => {
    try {
      context.off('page', onPage);
    } catch {}
    for (const p of context.pages()) {
      const cdp = p.__mobileUaCdp;
      delete p.__mobileUaApplied;
      delete p.__mobileUaCdp;
      if (!cdp) continue;
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
    context.__mobileUaArmed = null;
    context.__mobileUaApply = null;
  };
  log('移动身份通道已武装（Emulation UA→iPad Safari + CH 自洽 iOS + navigator 对齐）');
  return context.__mobileUaArmed;
}

/** 卸载移动身份（流程结束/失败后还原，避免污染同容器后续动作） */
export async function disarmMobileUaRoute(context) {
  if (typeof context.__mobileUaArmed === 'function') await context.__mobileUaArmed();
}

export async function armSmsChannel(context, challengePage, { log = () => {} } = {}) {
  // 1) QR 页提取 g.co 短链 code
  const qrUrl = await challengePage.evaluate(() => {
    const m = (document.body.innerText || '').match(/g\.co\/verify\/[A-Za-z0-9_-]+/);
    return m ? 'https://' + m[0] : null;
  }).catch(() => null);
  if (!qrUrl) return { ok: false, detail: 'QR 页未提取到 g.co 短链' };
  const code = qrUrl.match(/g\.co\/verify\/([A-Za-z0-9_-]+)/)?.[1];
  log(`武装链: code=${code}`);

  // 2) iPhone UA 的一次性 tab，全链同源 fetch
  const tab = await context.newPage();
  try {
    const cdp = await context.newCDPSession(tab);
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA });
    // 落到 accounts.google.com 源（begin 无参会跳 consent/error 无所谓，只要同源上下文）
    await tab.goto('https://accounts.google.com/devicephoneverification/begin?flow=browser', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await sleep(1200);

    const r = await tab.evaluate(async (code) => {
      const log = [];
      // a) shorturl → begin URL
      const html1 = await (await fetch(`/shorturl?ns=1&sc=${code}`, { credentials: 'include' })).text();
      const m = html1.match(/devicephoneverification\/begin\?[^"'\s<>]+/);
      if (!m) return { fail: 'shorturl 无 begin 链接', log };
      const beginUrl = 'https://accounts.google.com/' + m[0]
        .replace(/\\u003d/g, '=').replace(/\\u0026/g, '&').replace(/&quot;.*$/, '');
      log.push('begin 提取 ok');
      // b) begin → at/dsh/tl（插件原版 regex + ds:0 request 数组兜底）
      const h2 = await (await fetch(beginUrl, { credentials: 'include' })).text();
      const at = h2.match(/"SNlM0e":"([^"]+)"/)?.[1];
      const dsh = h2.match(/"Qzxixc":"([^"]+)"/)?.[1];
      let tl = h2.match(/key:\s*['"]ds:0['"][^\}]*data:\["([^"]+)"\]/)?.[1]
            || h2.match(/ADG-[A-Za-z0-9_-]+/)?.[0]
            || h2.match(/'ds:0'\s*:\s*\{id:'[^']+',request:\["([^"]+)"\]/)?.[1]
            || '';
      log.push(`tokens at=${!!at} dsh=${!!dsh} tl=${tl ? tl.slice(0, 8) + '…' : '空'}`);
      if (!at || !dsh) return { fail: 'token 提取失败', log }; // tl 新版不再下发——留空照常试 RPC
      // c) initiate
      const rpc = async (rpcid, payload, sp) => {
        const u = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sp}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
        const body = new URLSearchParams({ 'f.req': JSON.stringify([[[rpcid, JSON.stringify(payload), null, 'generic']]]), at });
        return (await (await fetch(u, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: body.toString() })).text());
      };
      const init = await rpc('MypxBd', [tl, dsh, false, null, null, false, null, null, 'browser'], '%2Fdevicephoneverification%2Finitiate');
      const initErr = init.match(/null,null,null,\[(\d+)\]/)?.[1];
      log.push(`initiate err=${initErr || '无'} body=${init.slice(0, 130).replace(/\n+/g, ' ')}`);
      if (initErr) return { fail: `initiate [${initErr}]`, log };
      // d) consent → rid
      const consentUrl = `https://accounts.google.com/devicephoneverification/consent?flow=browser&plt&dsh=${encodeURIComponent(dsh)}&hl=en&tl=${encodeURIComponent(tl)}`;
      const consentHtml = await (await fetch(consentUrl, { credentials: 'include' })).text();
      const rid = consentHtml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
      log.push(`rid=${rid ? rid.slice(0, 8) + '…' : '空'}`);
      if (!rid) return { fail: 'consent 无 UUID', log };
      // e) modacintro
      const mod = await rpc('YDtwf', [null, rid, dsh, 7, null, tl, false], '%2Fdevicephoneverification%2Fmodacintro');
      const modErr = mod.match(/null,null,null,\[(\d+)\]/)?.[1];
      const downgraded = mod.includes('[3,null,4]'); // 插件原版成功判据——无标记=假成功
      log.push(`modacintro err=${modErr || '无'} 含[3,null,4]=${downgraded} body=${mod.slice(0, 150).replace(/\n+/g, ' ')}`);
      if (modErr) return { fail: `modacintro [${modErr}]`, log };
      if (!downgraded) return { fail: 'modacintro 无降级标记（假成功）', log };
      return { ok: true, log };
    }, code).catch((e) => ({ fail: String(e.message || e).slice(0, 80) }));
    for (const l of r.log || []) log('  ' + l);
    if (!r.ok) return { ok: false, detail: r.fail || '武装链异常' };
    log('武装链完成');
    return { ok: true };
  } finally {
    await tab.close().catch(() => {});
  }
}
