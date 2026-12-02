#!/usr/bin/env node
/**
 * 真实 profile 指纹复测（本轮修完三处自证矛盾后，用来出「硬证据」）。
 *
 *   node scripts/test-fingerprint-live.js                 # 默认用 profiles\demo.live@gmail.com
 *   node scripts/test-fingerprint-live.js --profile <email>
 *   node scripts/test-fingerprint-live.js --json          # 只打印原始 JSON（便于贴证据）
 *
 * 做法与 docs/FINGERPRINT-LIVE.md 的采集方式一致：用项目自己的 openProfile({stealth:true}) 起
 * **真实 chrome.exe**（sidecar + connectOverCDP + addInitScript + CDP UA/时区覆写），
 * 只访问本地 127.0.0.1 探针页（loopback = 安全上下文，userAgentData / deviceMemory 才可见），
 * **不登录、不提交任何凭据、不点任何按钮**，跑完 closeSession。
 *
 * 断言（全部来自 docs/FINGERPRINT-LIVE.md 里被点名的三处矛盾）：
 *   1. screen.width 与 matchMedia('(min-device-width: <screen.width>px)') 自洽（同页不再有两个屏幕值）
 *   2. window.screenX 与真实 mousemove 的 (screenX - clientX) 自洽（不再伪造 0,0）
 *   3. Object.keys(window.chrome) 不含 runtime（0 扩展页面原生没有 chrome.runtime）
 *   4. navigator.userAgentData.brands 的 GREASE 品牌是 Not-A.Brand / 99
 *   5. fullVersionList 三项版本互不相同（Chromium≈157.x / GREASE=99.0.0.0 / 品牌=157.x）
 *   6. sec-ch-ua-platform-version 是 19.0.0（服务端实测的 HTTP 头，不是 JS 自报）
 */
import fs from 'node:fs';
import http from 'node:http';
import { config, ensureRuntimeDirs, bootstrapSettings } from '../src/config.js';
import { openProfile, closeSession } from '../src/browser.js';
import { fingerprintFor } from '../src/fingerprint.js';

bootstrapSettings();
ensureRuntimeDirs();

const argv = process.argv.slice(2);
const JSON_ONLY = argv.includes('--json');
const pIdx = argv.indexOf('--profile');
const PROFILE_EMAIL = pIdx >= 0 && argv[pIdx + 1] ? argv[pIdx + 1] : 'demo.live@gmail.com';
const bIdx = argv.indexOf('--browser');
const BROWSER = bIdx >= 0 && argv[bIdx + 1] ? String(argv[bIdx + 1]).toLowerCase() : 'chrome';

const ACCOUNT = {
  id: `live-${PROFILE_EMAIL.split('@')[0]}-${BROWSER}`,
  email: PROFILE_EMAIL,
  browser: BROWSER,
  // 不设 fpSeed：种子按 email 派生，保证「同一个 profile 永远同一套画像」
  browserMode: BROWSER === 'edge' ? 'edge' : 'sidecar'
};

/* 头侧形状真值（**裸浏览器实测**，不是猜的、也不是从 HAR 抄的）：
 *   裸 Chrome 157（Playwright channel:'chrome'、无注入、无 CDP UA override）：
 *     sec-ch-ua:                 "Not-A.Brand";v="99", "Google Chrome";v="157", "Chromium";v="157"
 *     sec-ch-ua-full-version-list:"Not-A.Brand";v="99.0.0.0", "Google Chrome";v="157.0.8103.81", "Chromium";v="157.0.8103.81"
 *     sec-ch-ua-platform-version: "19.0.0"
 *     JS navigator.userAgentData.brands: Not-A.Brand/99, Google Chrome/157, Chromium/157  ← 与头**逐项相同**
 *   裸 Edge 158（channel:'msedge'）：
 *     sec-ch-ua:                 "Chromium";v="158", "Not.A/Brand";v="24", "Microsoft Edge";v="158"
 *     sec-ch-ua-full-version-list:"Chromium";v="158.0.8127.89", "Not.A/Brand";v="24.0.0.0", "Microsoft Edge";v="158.0.4370.45"
 *     sec-ch-ua-platform-version: "19.0.0"
 * 要点：Chrome/Edge 的**头侧与 JS 侧品牌串完全一致**（名字、顺序、版本位都对得上），
 *      不存在「头用 Not_A Brand、JS 用 Not.A/Brand」这种分叉；把任一侧单独"统一"成别的形状，
 *      都会与浏览器自己的另一个面当场冲突。下面的断言就是把这条锁死。 */
const HEADER_TRUTH = {
  chrome: {
    order: ['Not-A.Brand', 'Google Chrome', 'Chromium'],
    grease: { brand: 'Not-A.Brand', version: '99', fullVersion: '99.0.0.0' }
  },
  edge: {
    order: ['Chromium', 'Not.A/Brand', 'Microsoft Edge'],
    grease: { brand: 'Not.A/Brand', version: '24', fullVersion: '24.0.0.0' }
  }
};

/** 把 "Brand";v="ver", "Brand2";v="ver2" 解析成有序数组 */
function parseChHeader(v) {
  if (!v) return [];
  const out = [];
  const re = /"([^"]+)"\s*;\s*v="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(v))) !== null) out.push({ brand: m[1], version: m[2] });
  return out;
}

const PROBE_HTML = `<!doctype html><meta charset="utf-8"><title>fp-live-probe</title>
<body><h1>fp-live-probe</h1>
<script>
window.__moves = [];
addEventListener('mousemove', function (e) {
  window.__moves.push({ clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, isTrusted: e.isTrusted });
});
</script></body>`;

/** 探针页 + 记录服务端实际收到的请求头（含 Accept-CH 后的高熵头） */
function startProbeServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/echo-ch')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ headers: req.headers }));
      return;
    }
    seen.push({ url, headers: req.headers });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // 触发第二次同源请求，服务端才能拿到高熵 hint
      'accept-ch': 'sec-ch-ua-full-version-list, sec-ch-ua-platform-version, sec-ch-ua-arch, sec-ch-ua-bitness, sec-ch-ua-model, sec-ch-ua-wow64, sec-ch-device-memory, sec-ch-dpr',
      'critical-ch': 'sec-ch-ua-platform-version'
    });
    res.end(PROBE_HTML);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

function readPage() {
  const mm = (q) => window.matchMedia(q).matches;
  const keys = (o) => (o ? Object.keys(o) : []);
  const own = (o) => (o ? Object.getOwnPropertyNames(o) : []);
  const chromeObj = window.chrome;
  const runtime = chromeObj ? chromeObj.runtime : undefined;
  return {
    screen: {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
      colorDepth: screen.colorDepth,
      pixelDepth: screen.pixelDepth
    },
    win: {
      innerWidth,
      innerHeight,
      outerWidth,
      outerHeight,
      screenX,
      screenY,
      screenLeft,
      screenTop,
      devicePixelRatio
    },
    media: {
      deviceWidthSelf: mm(`(device-width: ${screen.width}px)`),
      deviceWidthSelfMin: mm(`(min-device-width: ${screen.width}px)`),
      deviceWidthSelfPlusOne: mm(`(min-device-width: ${screen.width + 1}px)`),
      deviceHeightSelf: mm(`(device-height: ${screen.height}px)`),
      anyPointerCoarse: mm('(any-pointer: coarse)'),
      pointerCoarse: mm('(pointer: coarse)'),
      pointerFine: mm('(pointer: fine)'),
      hoverHover: mm('(hover: hover)'),
      prefersDark: mm('(prefers-color-scheme: dark)')
    },
    nav: {
      maxTouchPoints: navigator.maxTouchPoints,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      languages: (navigator.languages || []).slice(),
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      webdriver: navigator.webdriver
    },
    chrome: {
      exists: Boolean(chromeObj),
      keys: keys(chromeObj),
      ownProps: own(chromeObj),
      runtimeType: typeof runtime,
      runtimeId: runtime ? runtime.id : null,
      hasRuntimeIn: chromeObj ? 'runtime' in chromeObj : false,
      appKeys: chromeObj && chromeObj.app ? keys(chromeObj.app) : []
    },
    brands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => ({ brand: b.brand, version: b.version })) : null,
    moves: (window.__moves || []).slice(-4),
    movedCount: (window.__moves || []).length
  };
}

async function readHighEntropy() {
  if (!navigator.userAgentData) return { error: 'no userAgentData' };
  const v = await navigator.userAgentData.getHighEntropyValues([
    'architecture',
    'bitness',
    'model',
    'platformVersion',
    'uaFullVersion',
    'fullVersionList',
    'wow64'
  ]);
  return {
    platformVersion: v.platformVersion,
    uaFullVersion: v.uaFullVersion,
    architecture: v.architecture,
    bitness: v.bitness,
    model: v.model,
    wow64: v.wow64,
    fullVersionList: (v.fullVersionList || []).map((b) => ({ brand: b.brand, version: b.version })),
    brands: (v.brands || []).map((b) => ({ brand: b.brand, version: b.version }))
  };
}

/** 在 Worker 里再读一次平台版本（Worker 注入覆盖不到 ⇒ 只能是原生值）
 *  platformVersion 是高熵 hint，Worker 里同样必须走 getHighEntropyValues，
 *  直接读 navigator.userAgentData.platformVersion 永远是 undefined（原生也是）。 */
function readWorker() {
  return new Promise((resolve) => {
    try {
      const src = `self.onmessage = function(){
        var u = navigator.userAgentData;
        if (!u) { self.postMessage({ error: 'no userAgentData' }); return; }
        u.getHighEntropyValues(['platformVersion','uaFullVersion','fullVersionList']).then(function (v) {
          self.postMessage({ platformVersion: v.platformVersion, uaFullVersion: v.uaFullVersion, fullVersionList: (v.fullVersionList||[]).map(function(b){return {brand:b.brand,version:b.version};}), brands: u.brands.map(function(b){return {brand:b.brand,version:b.version};}), ua: navigator.userAgent, langs: navigator.languages });
        }, function (e) { self.postMessage({ error: String(e && e.message) }); });
      };`;
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      const t = setTimeout(() => resolve({ error: 'timeout' }), 5000);
      w.onmessage = (e) => {
        clearTimeout(t);
        resolve(e.data);
      };
      w.postMessage('go');
    } catch (e) {
      resolve({ error: String(e && e.message) });
    }
  });
}

async function main() {
  const fp = fingerprintFor(ACCOUNT);
  const { server, port, seen } = await startProbeServer();
  const url = `http://127.0.0.1:${port}/probe`;
  let session = null;
  const out = { profile: PROFILE_EMAIL, url, mode: null, fp: null, probe: null, high: null, worker: null, headers: null };
  try {
    // requireProxy:false 是语义选择，不是绕闸门：本脚本只把真实 profile 开到本地 127.0.0.1 探针页
    // （loopback = 安全上下文，userAgentData / deviceMemory 才可见），不提交任何凭据、不登录、
    // 不点任何按钮，与 src/proxy-policy.js 里 probe/warmup 那档「只读/本地动作」等价；
    // 若落到默认 requireForLogin=true，没配 proxy 的 profile 会被直接拦死，测不到真实指纹。
    session = await openProfile(ACCOUNT, { stealth: true, headless: false, browserMode: 'sidecar', requireProxy: false });
    out.mode = session.kind;
    out.fp = {
      browser: fp.browser,
      uaMajor: fp.uaMajor,
      fullVersion: fp.fullVersion,
      brands: fp.brands,
      osVersion: fp.osVersion,
      screen: fp.screen,
      viewport: fp.viewport,
      outer: fp.outer,
      maxTouchPoints: fp.maxTouchPoints,
      windowPos: fp.windowPos
    };
    const page = session.page;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    // 真实鼠标事件（Playwright 走 CDP Input 通道 ⇒ isTrusted=true），用来对账 screenX - clientX
    await page.mouse.move(200, 200);
    await page.mouse.move(320, 260);
    await page.waitForTimeout(300);
    out.probe = await page.evaluate(readPage);
    out.high = await page.evaluate(readHighEntropy);
    out.worker = await page.evaluate(readWorker);
    // 第二次同源请求：带上 Accept-CH 要求的高熵头
    out.headers = await page.evaluate(async () => {
      const r = await fetch('/echo-ch', { cache: 'no-store' });
      const j = await r.json();
      return j.headers;
    });
  } finally {
    if (session) await closeSession(ACCOUNT.id);
    server.close();
  }

  // ---- 断言 ----
  const p = out.probe;
  const move = (p.moves || [])[p.moves.length - 1] || null;
  const dx = move ? move.screenX - move.clientX : null;
  const dy = move ? move.screenY - move.clientY : null;
  const fv = (out.high.fullVersionList || []).map((b) => b.version);
  const grease = (p.brands || []).find((b) => /brand/i.test(b.brand)) || null;
  const hdrPv = out.headers ? out.headers['sec-ch-ua-platform-version'] : null;
  const hdrUa = out.headers ? out.headers['sec-ch-ua'] : null;
  const hdrFvl = out.headers ? out.headers['sec-ch-ua-full-version-list'] : null;

  const checks = [
    {
      name: '1a screen.width 与 (min-device-width: width) 自洽',
      ok: p.media.deviceWidthSelfMin === true && p.media.deviceWidthSelfPlusOne === false && p.media.deviceWidthSelf === true,
      detail: `screen=${p.screen.width}x${p.screen.height} device-width:${p.screen.width}=${p.media.deviceWidthSelf} min:${p.screen.width}=${p.media.deviceWidthSelfMin} min:${p.screen.width + 1}=${p.media.deviceWidthSelfPlusOne}`
    },
    {
      name: '1b maxTouchPoints 与 (any-pointer: coarse) 一致',
      ok: (p.nav.maxTouchPoints > 0) === (p.media.anyPointerCoarse === true),
      detail: `maxTouchPoints=${p.nav.maxTouchPoints} any-pointer:coarse=${p.media.anyPointerCoarse} pointer:fine=${p.media.pointerFine}`
    },
    {
      name: '1c outer - inner 是真实 Chrome UI 高度（不超 200px）',
      ok: (() => {
        const gap = p.win.outerHeight - p.win.innerHeight;
        return gap >= 0 && gap <= 200;
      })(),
      detail: `outer=${p.win.outerWidth}x${p.win.outerHeight} inner=${p.win.innerWidth}x${p.win.innerHeight} gap=${p.win.outerHeight - p.win.innerHeight}`
    },
    {
      // 真实 Chrome 的几何关系（同一条 UI 几何的两条独立测法）：
      //   event.screenX - event.clientX = window.screenX + 左边框(≈8)
      //   event.screenY - event.clientY = window.screenY + (outerInner 空档 - 上边框(≈8))
      // 旧实现 window.screenX/Y 报 0,0，而事件差分是 96/203 ⇒ 两条路差 96/203px，一测就穿。
      // 现在两边都来自真实窗口：x 差 ≤12px 边框，y 与 (outer-inner)=151 的偏差 ≤16px。
      name: '2 screenX/Y 与真实 mousemove 的 (screenX-clientX) 自洽（同一条 UI 几何）',
      ok:
        dx !== null &&
        Math.abs(dx - p.win.screenX) <= 12 &&
        Math.abs(dy - p.win.screenY - (p.win.outerHeight - p.win.innerHeight)) <= 16,
      detail: `window.screenX/Y=${p.win.screenX},${p.win.screenY} event(screenX-clientX)=${dx},${dy} outerInner=${p.win.outerHeight - p.win.innerHeight} isTrusted=${move ? move.isTrusted : 'n/a'} moves=${p.movedCount}`
    },
    {
      name: '3 window.chrome 不含 runtime（原生 0 扩展页面没有它）',
      ok: p.chrome.runtimeType === 'undefined' && p.chrome.keys.indexOf('runtime') === -1 && p.chrome.ownProps.indexOf('runtime') === -1,
      detail: `keys=[${p.chrome.keys.join(',')}] ownProps=[${p.chrome.ownProps.join(',')}] typeof chrome.runtime=${p.chrome.runtimeType}`
    },
    {
      name: '3b loadTimes / csi / app 仍在（只删 runtime，不动原生三个键）',
      ok: ['loadTimes', 'csi', 'app'].every((k) => p.chrome.keys.indexOf(k) >= 0),
      detail: `keys=[${p.chrome.keys.join(',')}]`
    },
    {
      name: `4 JS 侧 GREASE 品牌 = ${(HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.brand}/${(HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.version}`,
      ok:
        Boolean(grease) &&
        grease.brand === (HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.brand &&
        grease.version === (HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.version,
      detail: (p.brands || []).map((b) => `${b.brand}/${b.version}`).join(' ')
    },
    {
      // 与原生基线逐项一致（docs/fingerprint-live/baseline-native.json）：
      //   GREASE=99.0.0.0，Google Chrome 与 Chromium 都是浏览器完整版本（原生就相同）。
      // 所以判据是「GREASE 独立 + 两个真品牌等于 uaFullVersion」，不是「三项互不相同」——
      // 三项全不同反而是伪造（那正是旧实现的错：三项都被填成同一个 157.0.8103.81，加上 GREASE 名字还会错）。
      name: '5 fullVersionList：GREASE 用完整版本位、真品牌 = uaFullVersion（与原生逐项一致）',
      ok: (() => {
        const truth = HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome;
        const list = out.high.fullVersionList || [];
        const byName = (n) => (list.find((b) => b.brand === n) || {}).version;
        const realBrand = BROWSER === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
        return (
          list.length === 3 &&
          byName(truth.grease.brand) === truth.grease.fullVersion &&
          byName(realBrand) === out.high.uaFullVersion &&
          Boolean(byName('Chromium')) &&
          byName('Chromium') !== truth.grease.fullVersion
        );
      })(),
      detail:
        (out.high.fullVersionList || []).map((b) => `${b.brand}/${b.version}`).join(' ') +
        ` uaFullVersion=${out.high.uaFullVersion}` +
        (BROWSER === 'edge' ? '（已知残留：Edge 拿不到内嵌 Chromium 构建号，Chromium 项暂用引擎版本；原生 Edge 为 158.0.8127.89）' : '')
    },
    {
      name: '6 HTTP 头 sec-ch-ua-platform-version = 19.0.0',
      ok: /"?19\.0\.0"?/.test(String(hdrPv || '')),
      detail: `header=${hdrPv} js=${out.high.platformVersion} worker=${out.worker.platformVersion || out.worker.error}`
    },
    {
      name: '6b 主世界 / Worker 平台版本一致（Worker 是原生值，改不了）',
      ok: String(out.high.platformVersion) === String(out.worker.platformVersion),
      detail: `main=${out.high.platformVersion} worker=${out.worker.platformVersion} worker.brands=${(out.worker.brands || []).map((b) => b.brand + '/' + b.version).join(' ')}`
    },
    {
      name: '6c 头 sec-ch-ua 的品牌名/顺序 = 裸浏览器实测（防「统一」回退）',
      ok: (() => {
        const truth = HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome;
        const got = parseChHeader(hdrUa);
        const greaseEntry = got.find((b) => b.brand === truth.grease.brand) || {};
        return (
          got.length === 3 &&
          got.map((b) => b.brand).join('>') === truth.order.join('>') &&
          greaseEntry.version === truth.grease.version
        );
      })(),
      detail: `sec-ch-ua=${hdrUa} 期望 order=${(HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).order.join(' → ')} GREASE=${(HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.brand}/${(HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome).grease.version}`
    },
    {
      name: '6d 头 side 与 JS side 的品牌串逐项相同（Chrome/Edge 的同一份元数据两个面）',
      ok: (() => {
        const h = parseChHeader(hdrUa).map((b) => `${b.brand}/${b.version}`).join(' ');
        const j = (p.brands || []).map((b) => `${b.brand}/${b.version}`).join(' ');
        return h === j && h.length > 0;
      })(),
      detail: `header=${parseChHeader(hdrUa).map((b) => `${b.brand}/${b.version}`).join(' ')} | js=${(p.brands || []).map((b) => `${b.brand}/${b.version}`).join(' ')}`
    },
    {
      name: '6e 头 full-version-list：GREASE 用完整版本位（99.0.0.0 / 24.0.0.0），真品牌 = uaFullVersion',
      ok: (() => {
        const truth = HEADER_TRUTH[BROWSER] || HEADER_TRUTH.chrome;
        const got = parseChHeader(hdrFvl);
        const greaseEntry = got.find((b) => b.brand === truth.grease.brand) || {};
        const realBrand = BROWSER === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
        const realEntry = got.find((b) => b.brand === realBrand) || {};
        return (
          got.length === 3 &&
          greaseEntry.version === truth.grease.fullVersion &&
          realEntry.version === out.high.uaFullVersion
        );
      })(),
      detail: `sec-ch-ua-full-version-list=${hdrFvl} uaFullVersion=${out.high.uaFullVersion}`
    },
    {
      name: '6f 头 platform-version = JS getHighEntropyValues 的 platformVersion（两个面同值）',
      ok: String(hdrPv || '').replace(/"/g, '') === String(out.high.platformVersion),
      detail: `header=${hdrPv} js=${out.high.platformVersion}`
    },
    {
      name: '6g 头 arch/bitness/mobile/model/wow64 与 JS 一致',
      ok: (() => {
        const h = out.headers || {};
        const q = (v) => String(v || '').replace(/"/g, '');
        return (
          q(h['sec-ch-ua-arch']) === out.high.architecture &&
          q(h['sec-ch-ua-bitness']) === out.high.bitness &&
          q(h['sec-ch-ua-mobile']) === '?0' &&
          q(h['sec-ch-ua-model']) === '' &&
          q(h['sec-ch-ua-wow64']) === '?0'
        );
      })(),
      detail: `arch=${out.headers && out.headers['sec-ch-ua-arch']} bitness=${out.headers && out.headers['sec-ch-ua-bitness']} mobile=${out.headers && out.headers['sec-ch-ua-mobile']} model=${out.headers && out.headers['sec-ch-ua-model']} wow64=${out.headers && out.headers['sec-ch-ua-wow64']}`
    }
  ];

  if (JSON_ONLY) {
    console.log(JSON.stringify({ ...out, checks, arithmetic: { dx, dy, headerPlatformVersion: hdrPv } }, null, 2));
  } else {
    console.log(`profile: ${PROFILE_EMAIL}   模式: ${out.mode}   探针: ${url}`);
    console.log(`画像: browser=${out.fp.browser} major=${out.fp.uaMajor} full=${out.fp.fullVersion} osVersion=${out.fp.osVersion}`);
    console.log(`      screen=${out.fp.screen.width}x${out.fp.screen.height} avail=${out.fp.screen.availWidth}x${out.fp.screen.availHeight} viewport=${out.fp.viewport.width}x${out.fp.viewport.height} maxTouchPoints=${out.fp.maxTouchPoints}`);
    console.log(`      brands=${out.fp.brands.map((b) => `${b.brand}/${b.version}/${b.fullVersion}`).join(' ')}`);
    console.log('');
    let pass = 0;
    for (const c of checks) {
      console.log(`${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}`);
      console.log(`        ${c.detail}`);
      if (c.ok) pass++;
    }
    console.log(`\n断言 ${pass}/${checks.length}`);
    console.log('\n--- 原始 JSON（贴证据用）---');
    console.log(
      JSON.stringify(
        {
          screen: p.screen,
          win: p.win,
          media: p.media,
          nav: { maxTouchPoints: p.nav.maxTouchPoints, platform: p.nav.platform, webdriver: p.nav.webdriver },
          chrome: p.chrome,
          brands: p.brands,
          moves: p.moves,
          high: out.high,
          worker: out.worker,
          headers: {
            'sec-ch-ua': hdrUa,
            'sec-ch-ua-full-version-list': hdrFvl,
            'sec-ch-ua-platform-version': hdrPv,
            'sec-ch-ua-model': out.headers && out.headers['sec-ch-ua-model'],
            'accept-language': out.headers && out.headers['accept-language']
          }
        },
        null,
        2
      )
    );
  }

  const allOk = checks.every((c) => c.ok);
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('复测异常:', e);
  process.exit(2);
});
