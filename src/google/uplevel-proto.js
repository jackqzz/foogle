/**
 * upleveling 挑战协议层：batchexecute 直发替代 DOM 填表（mohlkescharmann 抓链逆向 2026-12-03）。
 *
 * 逆向来源：/tmp/shellcap capture —— 实证链
 *   selection → i9UzT（选验证方式，DOM 点击已可靠，暂不协议化）
 *   iap        → B4hajb 提交手机号 ["SMS","+<phone>","gb",…,2,2,1]
 *   iap/verify → WZfWSd [1,17]（就绪信标）→ B4hajb 提交验证码 […,"<code>",…,2,3,1]
 *   spinner    → g5Cure [] + ihzRS（收官，由页面自然导航触发，不协议化）
 *
 * 模板纪律：不重造位置数组——golden-template 字面替换（TL/continue/phone/code/authuser），
 * null 位序永远与抓包一致。TL 有两枚：TL1=selection 页令牌（continue URL 内），
 * TL2=challenge 会话令牌（当前页 URL + flow 描述符内）。at=SNlM0e 同源提取。
 *
 * 失败语义：协议提交后 DOM 复核（reload 后检测步骤）——server 态推进与否以页面重渲染为准，
 * 不猜响应载荷（响应体未抓全）。模板提取不到/提交异常 → 返回 ok:false 由调用方回落 DOM。
 */

import { logger } from '../util/log.js';

/* 从页面上下文提取 at(SNlM0e) 令牌——batchexecute 防伪凭证，随页面颁发 */
export async function extractAtToken(page) {
  return page.evaluate(() => {
    try {
      const wiz = window.WIZ_global_data;
      if (wiz?.SNlM0e) return wiz.SNlM0e;
    } catch { /* */ }
    const html = document.documentElement.innerHTML;
    const m = html.match(/"SNlM0e":"([^"]+)"/) || html.match(/SNlM0e['"]?\s*[:=]\s*['"]([^'"]+)['"]/);
    return m ? m[1] : null;
  }).catch(() => null);
}

/** 从 URL 提取 TL 参数 */
function tlOf(url) {
  const m = /[?&]TL=([^&]+)/.exec(url || '');
  return m ? m[1] : '';
}

/** 机会主义快照：凡是看到 uplevelingstep/selection URL 就记下来——它是 B4hajb
 *  flow 描述符里 continue/TL1 的唯一来源，页面一旦前进到 iap 就再也看不到。 */
export function stashUplevelCtx(page) {
  try {
    const url = page.url() || '';
    if (/uplevelingstep\/selection/.test(url)) {
      const au = /[?&]authuser=(\d+)/.exec(url)?.[1];
      page.__uplevelCtx = { ...(page.__uplevelCtx || {}), selectionUrl: url, authuser: au };
      return true;
    }
  } catch { /* */ }
  return false;
}

/**
 * 组装协议上下文。selectionUrl 由 stashUplevelCtx 在侦查阶段机会捕获
 * （detectSmsStep 见 selection 页就快照进 page.__uplevelCtx）。
 */
export function collectCtx(page) {
  const url = page.url() || '';
  const tl2 = tlOf(url);
  const stash = page.__uplevelCtx || {};
  const continueUrl = stash.selectionUrl || '';
  const tl1 = tlOf(continueUrl);
  const au = /[?&]authuser=(\d+)/.exec(url)?.[1] || /\/u\/(\d+)\//.exec(url)?.[1] || stash.authuser || '0';
  if (!tl2 || !continueUrl) return null;
  return { tl1, tl2, continueUrl, authuser: au };
}

/** 构造 batchexecute POST body（f.req + at）。第4段按抓链保真：B4hajb 用 "generic"，WZfWSd 用 "1" */
function buildBody(rpcid, innerJson, at, sig = 'generic') {
  const freq = encodeURIComponent(JSON.stringify([[[rpcid, JSON.stringify(innerJson), null, sig]]]));
  return `f.req=${freq}&at=${encodeURIComponent(at)}&`;
}

/* —— golden templates（2026-12-03 mohlke 抓链，占位符字面替换）—— */

function phoneInner(ctx, phone) {
  const tail = [null, null, null, 'SMS'];
  // 手机号数组：["SMS","+<phone>","gb",null×8,2,2,1]
  const phoneArr = ['SMS', phone.startsWith('+') ? phone : `+${phone}`, 'gb', null, null, null, null, null, null, null, 2, 2, 1];
  const challenge = [17, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, phoneArr];
  const flowKv = [
    [['TL', ctx.tl2], ['cid', '1'], ['continue', ctx.continueUrl], ['flowName', 'GlifWebSignIn']],
    'accounts.google.com',
    '/v3/signin/challenge/iap'
  ];
  return [1, 1, null, challenge, [null, null, null, null, ctx.continueUrl], null, flowKv, null, []];
}

function codeInner(ctx, code) {
  const codeArr = [null, null, null, String(code), null, 2, null, null, null, null, 2, 3, 1];
  const challenge = [17, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, codeArr];
  const flowKv = [
    [['TL', ctx.tl2], ['cid', '1'], ['continue', ctx.continueUrl], ['flowName', 'GlifWebSignIn']],
    'accounts.google.com',
    '/v3/signin/challenge/iap/verify'
  ];
  return [1, 1, null, challenge, [null, null, null, null, ctx.continueUrl], null, flowKv, null, []];
}

function readyBeaconInner() {
  return [1, 17];
}

/** 页面内发 batchexecute。返回 {status, body} 或 null */
async function fireRpc(page, rpcid, innerJson, at, sourcePath, sig = 'generic') {
  const body = buildBody(rpcid, innerJson, at, sig);
  return page.evaluate(async ({ body, sourcePath, rpcid }) => {
    try {
      const u = new URL(window.location.href);
      const path = `/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=${rpcid}&source-path=${encodeURIComponent(sourcePath)}`;
      const resp = await fetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      });
      const text = await resp.text();
      return { status: resp.status, body: text.slice(0, 3000) };
    } catch (e) {
      return { status: 0, body: String(e) };
    }
  }, { body, sourcePath, rpcid }).catch(() => null);
}

/**
 * 协议提交手机号。返回 {ok, detail, proto:true} —— ok=true 只代表 RPC 无异常送达，
 * 是否被 Google 接受由调用方 reload 后 DOM 复核。
 */
export async function submitPhoneProto(page, phone) {
  const ctx = collectCtx(page);
  if (!ctx) return { ok: false, detail: '协议上下文不齐（缺 TL/continue）', proto: true };
  const at = await extractAtToken(page);
  if (!at) return { ok: false, detail: 'SNlM0e 提取失败', proto: true };
  const r = await fireRpc(page, 'B4hajb', phoneInner(ctx, phone), at, '/v3/signin/challenge/iap');
  if (!r || r.status !== 200) return { ok: false, detail: `RPC 状态 ${r?.status || 0}`, proto: true };
  if (/\["wrb\.fr","B4hajb",null/.test(r.body) || /TypeError|Error/.test(r.body.slice(0, 200))) {
    return { ok: false, detail: 'B4hajb 返回空载荷/错误', proto: true };
  }
  logger.dim('  协议提交手机号已送达（B4hajb 200）');
  return { ok: true, detail: 'proto submit', proto: true };
}

/**
 * 协议提交验证码（含 WZfWSd 就绪信标，按抓链保真）。
 */
export async function submitCodeProto(page, code) {
  const ctx = collectCtx(page);
  if (!ctx) return { ok: false, detail: '协议上下文不齐', proto: true };
  const at = await extractAtToken(page);
  if (!at) return { ok: false, detail: 'SNlM0e 提取失败', proto: true };
  await fireRpc(page, 'WZfWSd', readyBeaconInner(), at, '/v3/signin/challenge/iap/verify', '1').catch(() => null);
  const r = await fireRpc(page, 'B4hajb', codeInner(ctx, code), at, '/v3/signin/challenge/iap/verify');
  if (!r || r.status !== 200) return { ok: false, detail: `RPC 状态 ${r?.status || 0}`, proto: true };
  logger.dim('  协议提交验证码已送达（B4hajb 200）');
  return { ok: true, detail: 'proto submit', proto: true };
}

export default { extractAtToken, collectCtx, submitPhoneProto, submitCodeProto };
