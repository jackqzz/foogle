#!/usr/bin/env node
/**
 * 二维码降级：离线链路 + 真机请求头采集
 *
 *   node scripts/test-qr-downgrade.js              # 离线 mock（默认）
 *   node scripts/test-qr-downgrade.js --live       # 真机 Edge，只验 UA 覆盖 / client hints 删除
 *   node scripts/test-qr-downgrade.js --json       # 机器可读结果
 *
 * 离线模式起一个本地 HTTP 服务假装是 accounts.google.com，覆盖三步 RPC：
 *   begin 页（发 at/dsh/tl）→ batchexecute(MypxBd) → consent(发 UUID) → batchexecute(YDtwf → [3,null,4])
 * 这样能在没有真实二维码挑战的情况下验证：token 提取、两次 RPC 的 URL 与 payload、成功标记判定、二级跳计算。
 */
import http from 'node:http';
import { runDowngradeFlow, computeNextUrl, extractTokens, summarizeHeaders, DEFAULT_RPC } from '../src/google/qr-downgrade.js';

const ARGS = new Set(process.argv.slice(2));
const LIVE = ARGS.has('--live');
const JSON_OUT = ARGS.has('--json');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: Boolean(cond), detail });
  if (!JSON_OUT) console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}
function eq(name, actual, expected, detail = '') {
  ok(name, actual === expected, detail || `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

/* ------------------------------ mock Google ------------------------------ */

const UUID = '11111111-2222-3333-4444-555555555555';
const TOKEN_AT = 'AT-test-1234567890';
const TOKEN_DSH = 'DSH-test-0987654321';
const TOKEN_TL = 'ADG-testtlvalue';

function beginHtml() {
  return `<!doctype html><html><body><script>
    window.__cfg = {"SNlM0e":"${TOKEN_AT}","Qzxixc":"${TOKEN_DSH}"};
    var cfg = {key: 'ds:0', data:["${TOKEN_TL}"]};
    var link = "/devicephoneverification/begin?dsh=${TOKEN_DSH}&hl=en";
  </script></body></html>`;
}
function consentHtml() {
  return `<!doctype html><html><body><div data-rid="${UUID}"></div></body></html>`;
}

/** 记录实际收到的每个请求，作为「采集」证据 */
const seen = [];

function startMock({ okMark = true } = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, path: u.pathname, search: u.search, body: body.slice(0, 400) });
        const send = (code, text) => {
          res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' });
          res.end(text);
        };
        if (u.pathname === '/g.co/verify/TOKEN123') {
          return send(200, `<html><body>redirecting... /devicephoneverification/begin?dsh=${TOKEN_DSH}&hl=en</body></html>`);
        }
        if (u.pathname === '/devicephoneverification/begin') return send(200, beginHtml());
        if (u.pathname === '/devicephoneverification/consent') return send(200, consentHtml());
        if (u.pathname.endsWith('/batchexecute')) {
          const rpcids = u.searchParams.get('rpcids') || '';
          if (rpcids === DEFAULT_RPC.init) return send(200, ')]}\'\n\n[["wrb.fr","MypxBd","[1,null,0]",null,null,null,"generic"]]');
          if (rpcids === DEFAULT_RPC.modac) {
            const payload = okMark ? '[3,null,4]' : '[2,null,0]';
            return send(200, `)]}'\n\n[["wrb.fr","YDtwf","${payload}",null,null,null,"generic"]]`);
          }
          return send(200, ')]}\'\n\n[]');
        }
        return send(404, 'not found');
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/** 把 Node fetch 包成 makeHttpClient 需要的 {status(), url(), text()} 形状 */
function makeRequest() {
  return {
    async get(url) {
      const r = await fetch(url, { redirect: 'follow' });
      const t = await r.text();
      return { status: () => r.status, url: () => r.url, text: async () => t };
    },
    async post(url, opts = {}) {
      const form = opts.form || {};
      const body = new URLSearchParams(form).toString();
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      });
      const t = await r.text();
      return { status: () => r.status, text: async () => t };
    }
  };
}

/* ------------------------------ 离线链路 ------------------------------ */

async function runOffline() {
  // --- 正例 ---
  seen.length = 0;
  const { srv, port } = await startMock({ okMark: true });
  const origin = `http://127.0.0.1:${port}`;
  const logs = [];
  let res;
  try {
    res = await runDowngradeFlow({
      request: makeRequest(),
      origin,
      qrUrl: `${origin}/g.co/verify/TOKEN123`,
      rpc: DEFAULT_RPC,
      log: (m) => logs.push(String(m))
    });
  } finally {
    srv.close();
  }

  ok('L0 降级成功', res.downgraded === true, `stage=${res.stage} rid=${res.rid}`);
  eq('rid 是 UUID', res.rid, UUID);
  eq('initStatus 200', res.initStatus, 200);
  eq('ydStatus 200', res.ydStatus, 200);
  ok('ydBody 含成功标记', String(res.ydBody || '').includes(DEFAULT_RPC.okMark));
  eq('token at 提取正确', res.at, TOKEN_AT);
  eq('token dsh 提取正确', res.dsh, TOKEN_DSH);
  eq('token tl 提取正确', res.tl, TOKEN_TL);

  // --- 采集：实际打出去的请求 ---
  const paths = seen.map((s) => `${s.method} ${s.path}`);
  ok('请求过 begin 页', paths.some((p) => p.includes('/devicephoneverification/begin')), paths.join(' | '));
  ok('请求过 consent', paths.some((p) => p.includes('/devicephoneverification/consent')));
  const initCall = seen.find((s) => s.path.endsWith('/batchexecute') && s.search.includes(DEFAULT_RPC.init));
  const modacCall = seen.find((s) => s.path.endsWith('/batchexecute') && s.search.includes(DEFAULT_RPC.modac));
  ok('调过 initiate RPC', Boolean(initCall), initCall ? initCall.search.slice(0, 90) : 'missing');
  ok('调过 modacintro RPC', Boolean(modacCall));
  ok('initiate 的 source-path 正确', Boolean(initCall && initCall.search.includes('devicephoneverification%2Finitiate')));
  ok('modacintro 的 source-path 正确', Boolean(modacCall && modacCall.search.includes('devicephoneverification%2Fmodacintro')));
  ok('payload 带 dsh', Boolean(initCall && decodeURIComponent(initCall.body).includes(TOKEN_DSH)));
  ok('collector 收到日志', logs.length >= 4, `${logs.length} 行`);

  // --- 负例：服务端不回 [3,null,4] ---
  const neg = await startMock({ okMark: false });
  let negRes;
  try {
    negRes = await runDowngradeFlow({
      request: makeRequest(),
      origin: `http://127.0.0.1:${neg.port}`,
      qrUrl: `http://127.0.0.1:${neg.port}/g.co/verify/TOKEN123`,
      rpc: DEFAULT_RPC,
      log: () => {}
    });
  } finally {
    neg.srv.close();
  }
  ok('缺成功标记时 downgraded=false', negRes.downgraded === false, `ydBody=${String(negRes.ydBody).slice(0, 40)}`);

  // --- 负例：页面没有 token ---
  const bare = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>nothing here</body></html>');
    });
    s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port }));
  });
  let tokenErr = '';
  try {
    await runDowngradeFlow({
      request: makeRequest(),
      origin: `http://127.0.0.1:${bare.port}`,
      qrUrl: `http://127.0.0.1:${bare.port}/devicephoneverification/begin?x=1`,
      rpc: DEFAULT_RPC,
      log: () => {}
    });
  } catch (e) {
    tokenErr = e.message;
  } finally {
    bare.s.close();
  }
  ok('缺 token 时报错清晰', /未能提取 SNlM0e/.test(tokenErr), tokenErr.slice(0, 70));

  // --- 二级跳 ---
  eq(
    'qrcode 路径 → /challenge/iap + idv_xdevice=1',
    computeNextUrl('https://accounts.google.com/v3/signin/challenge/iap/qrcode?dsh=X&continue=https%3A%2F%2Fmyaccount.google.com%2F'),
    'https://accounts.google.com/v3/signin/challenge/iap?dsh=X&continue=https%3A%2F%2Fmyaccount.google.com%2F&idv_xdevice=1'
  );
  const up = computeNextUrl(
    'https://accounts.google.com/v3/signin/challenge/iap/qrcode?continue=' +
      encodeURIComponent('https://accounts.google.com/uplevelingstep/abc?authuser=1&idv_xdevice=0')
  );
  ok('uplevelingstep 分支带 idv_xdevice=1', /idv_xdevice=1/.test(up) && !/qrcode/.test(up), up.slice(0, 110));

  // --- token 正则（不依赖 HTTP） ---
  const t = extractTokens(beginHtml());
  ok('extractTokens 直读 HTML', t.at === TOKEN_AT && t.dsh === TOKEN_DSH && t.tl === TOKEN_TL);
}

/* ------------------------------ 真机采集 ------------------------------ */

async function runLive() {
  const { loadPlaywright } = await import('../src/pw.js');
  const pw = await loadPlaywright();
  const { openMobileWindow, summarizeHeaders } = await import('../src/google/qr-downgrade.js');
  const browser = await pw.chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  // 桌面身份：先导航一次，读 navigator 侧的 UA（不需要 route）
  await page.goto('https://accounts.google.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  const deskUa = await page.evaluate(() => navigator.userAgent).catch(() => '');
  ok('真机：桌面身份拿到 UA', Boolean(deskUa), String(deskUa).slice(0, 80));
  ok('真机：桌面 UA 不是移动端', !/iPad|iPhone|Mobile/.test(deskUa));

  // 移动身份：openMobileWindow 会挂 route，route 里顺手记录了原始请求头
  const handle = await openMobileWindow(context, page);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const mobUa = await page.evaluate(() => navigator.userAgent).catch(() => '');
  ok('真机：移动身份 UA 已变成 iPad/iPhone', /iPad|iPhone/.test(mobUa), String(mobUa).slice(0, 90));

  const navData = await page.evaluate(() => {
    const d = navigator.userAgentData;
    return d ? { brands: (d.brands || []).map((b) => b.brand), mobile: d.mobile, platform: d.platform } : null;
  }).catch(() => null);
  ok('真机：userAgentData 已清空（iOS Safari 不发 UA-CH）', !navData || (navData.brands || []).length === 0, JSON.stringify(navData));

  const raw = handle.lastRequestHeaders;
  const s = summarizeHeaders(raw ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v])) : null);
  ok('真机：route 采到了原始请求头', s.captured === true);
  if (s.captured) {
    ok('真机：原始头里的 UA 是移动端（setUserAgentOverride 生效）', s.isMobileUA === true, String(s.userAgent).slice(0, 90));
    ok('真机：原始头里仍带 sec-ch-ua*（正是 route 要删的）', s.clientHintCount > 0, `count=${s.clientHintCount} keys=${Object.keys(s.clientHints).join(',')}`);
  }

  await handle.release().catch(() => {});
  await browser.close().catch(() => {});
}

/* ------------------------------ main ------------------------------ */

(async () => {
  try {
    if (LIVE) await runLive();
    else await runOffline();
  } catch (e) {
    ok('未捕获异常', false, e && e.message ? e.message : String(e));
  }
  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  if (JSON_OUT) {
    console.log(JSON.stringify({ pass, fail, total: results.length, results }, null, 2));
  } else {
    console.log(`\n${pass}/${results.length} 通过${fail ? `，${fail} 失败` : ''}`);
  }
  process.exit(fail ? 1 : 0);
})();
