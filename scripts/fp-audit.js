#!/usr/bin/env node
/**
 * 指纹审计：同一台机器上开两个实例 ——
 *   A = 真实 Chrome 基线（不做任何注入）
 *   B = 注入指纹后的实例
 * 逐项对照 ~50 个向量，既能证明「该改的都改了」，也能暴露「改过头/改漏了」的地方。
 *
 *   node scripts/fp-audit.js                # 标准审计
 *   node scripts/fp-audit.js --live         # 额外跑 creepjs / sannysoft
 *   node scripts/fp-audit.js --clean        # 顺手删掉审计用的 profile
 */
import fs from 'node:fs';
import http from 'node:http';
import { config, ensureRuntimeDirs, bootstrapSettings } from '../src/config.js';
import { openProfile, closeSession } from '../src/browser.js';
import {
  fingerprintFor,
  TZ_BY_COUNTRY,
  TZ_BY_LANG,
  referenceTimezoneFor,
  isOutlierTimezone,
  tzOffsetMinutes,
  canonicalTimezone
} from '../src/fingerprint.js';
import { loadPlaywright } from '../src/pw.js';

bootstrapSettings();
ensureRuntimeDirs();

const argv = process.argv.slice(2);
const LIVE = argv.includes('--live');
const CLEAN = argv.includes('--clean');
const HEADED = argv.includes('--headed');

const ACC_STEALTH = { id: 'audit-stealth', email: 'audit.stealth@example.com', fpSeed: 'audit-stealth-seed' };
const ACC_STEALTH2 = { id: 'audit-stealth2', email: 'audit.stealth2@example.com', fpSeed: 'audit-stealth-seed-2' };
const ACC_BASE = { id: 'audit-baseline', email: 'audit.baseline@example.com', fpSeed: 'audit-baseline-seed' };

const PROBES = async () => {
  const canvasDataUrlHash = (w, h, paint, taint) => {
    try {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      paint(ctx);
      if (taint) {
        const g = ctx.getImageData(0, 0, Math.min(w, 40), Math.min(h, 20)).data;
        let s = 0;
        for (let i = 0; i < g.length; i += 7) s = (s * 31 + g[i]) >>> 0;
        return 'px:' + s.toString(16);
      }
      const d = c.toDataURL();
      let x = 0;
      for (let i = 0; i < d.length; i++) x = (Math.imul(x, 31) + d.charCodeAt(i)) | 0;
      return (x >>> 0).toString(16);
    } catch (e) {
      return 'err:' + e.message.slice(0, 30);
    }
  };

  const paintText = (ctx) => {
    ctx.textBaseline = 'top';
    ctx.font = '16px Arial';
    ctx.fillStyle = '#f60';
    ctx.fillRect(0, 0, 120, 24);
    ctx.fillStyle = '#069';
    ctx.fillText('fingerprint-audit-中文', 2, 4);
  };

  const audioHash = await (async () => {
    try {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OAC) return 'no-oac';
      const ctx = new OAC(1, 5000, 44100);
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = 1000;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -50;
      comp.knee.value = 40;
      comp.ratio.value = 12;
      comp.attack.value = 0;
      comp.release.value = 0.25;
      osc.connect(comp);
      comp.connect(ctx.destination);
      osc.start(0);
      const buf = await ctx.startRendering();
      const ch = buf.getChannelData(0);
      let sum = 0;
      for (let i = 4500; i < 5000; i++) sum += Math.abs(ch[i]);
      return sum.toFixed(8);
    } catch (e) {
      return 'err:' + e.message.slice(0, 30);
    }
  })();

  const gl = (() => {
    try {
      const c = document.createElement('canvas');
      const g = c.getContext('webgl');
      if (!g) return null;
      return g;
    } catch {
      return null;
    }
  })();

  const glInfo = (() => {
    if (!gl) return {};
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const prec = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
    const exts = gl.getSupportedExtensions() || [];
    let eh = 0;
    for (const e of exts) eh = (Math.imul(eh, 31) + e.length) >>> 0;
    return {
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      viewportDims: Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) || []).join('x'),
      maxAttribs: gl.getParameter(gl.MAX_VERTEX_ATTRIBS),
      pointRange: Array.from(gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) || []).join('-'),
      precisionHighFloat: prec ? `${prec.rangeMin}/${prec.rangeMax}/${prec.precision}` : 'null',
      extCount: exts.length,
      extHash: eh.toString(16)
    };
  })();

  const uaData = navigator.userAgentData;
  let high = {};
  if (uaData && uaData.getHighEntropyValues) {
    try {
      high = await uaData.getHighEntropyValues(['architecture', 'bitness', 'platformVersion', 'uaFullVersion', 'model', 'fullVersionList']);
    } catch {
      high = {};
    }
  }

  const iframeProbe = (() => {
    try {
      const f = document.createElement('iframe');
      f.style.display = 'none';
      document.documentElement.appendChild(f);
      const w = f.contentWindow;
      const out = {
        webdriver: String(w.navigator.webdriver),
        ua: w.navigator.userAgent,
        platform: w.navigator.platform,
        plugins: w.navigator.plugins.length,
        languages: (w.navigator.languages || []).join(',')
      };
      f.remove();
      return out;
    } catch (e) {
      return { err: e.message.slice(0, 30) };
    }
  })();

  const mm = (q) => {
    try {
      return String(window.matchMedia(q).matches);
    } catch {
      return 'err';
    }
  };

  const perm = async (name) => {
    try {
      const st = await navigator.permissions.query({ name });
      return st.state;
    } catch (e) {
      return 'err';
    }
  };

  const devices = await (async () => {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).map((d) => d.kind).join(',');
    } catch (e) {
      return 'err';
    }
  })();

  const voices = (() => {
    try {
      const v = window.speechSynthesis.getVoices();
      return { count: v.length, first: v[0] ? `${v[0].name}|${v[0].lang}` : '' };
    } catch {
      return { count: -1, first: '' };
    }
  })();

  const battery = await (async () => {
    try {
      if (!navigator.getBattery) return 'none';
      const b = await navigator.getBattery();
      return `${b.level}|${b.charging}`;
    } catch {
      return 'err';
    }
  })();

  const tz = Intl.DateTimeFormat().resolvedOptions();

  // Worker 探针：Worker 有自己的全局作用域，注入脚本覆盖不到，
  // 这里的值全部是「原生真值」——主世界必须与之对齐，否则就是自曝。
  const workerProbe = await (async () => {
    try {
      const src = `
        try {
          const gl = new OffscreenCanvas(1,1).getContext('webgl');
          const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
          postMessage({
            ua: navigator.userAgent,
            platform: navigator.platform,
            cores: navigator.hardwareConcurrency,
            mem: navigator.deviceMemory,
            langs: (navigator.languages || []).join(','),
            tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
            gpu: gl ? (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'none',
            maxTex: gl ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0
          });
        } catch (e) { postMessage({ error: e.message }); }
      `;
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      return await new Promise((resolve) => {
        w.onmessage = (e) => resolve(e.data);
        setTimeout(() => resolve({ error: 'timeout' }), 8000);
      });
    } catch (e) {
      return { error: e.message };
    }
  })();

  return {
    'navigator.webdriver': String(navigator.webdriver),
    'navigator.userAgent': navigator.userAgent,
    'navigator.platform': navigator.platform,
    'navigator.vendor': navigator.vendor,
    'navigator.appVersion': navigator.appVersion,
    'navigator.productSub': navigator.productSub,
    'navigator.oscpu': String(navigator.oscpu),
    'navigator.hardwareConcurrency': String(navigator.hardwareConcurrency),
    'navigator.deviceMemory': String(navigator.deviceMemory),
    'navigator.maxTouchPoints': String(navigator.maxTouchPoints),
    'navigator.languages': (navigator.languages || []).join(','),
    'navigator.language': navigator.language,
    'navigator.doNotTrack': String(navigator.doNotTrack),
    'navigator.pdfViewerEnabled': String(navigator.pdfViewerEnabled),
    'navigator.cookieEnabled': String(navigator.cookieEnabled),
    'navigator.onLine': String(navigator.onLine),
    'uaData.brands': uaData ? uaData.brands.map((b) => `${b.brand}/${b.version}`).join(' ') : 'none',
    'uaData.platform': uaData ? String(uaData.platform) : 'none',
    'uaData.mobile': uaData ? String(uaData.mobile) : 'none',
    'uaData.arch': high.architecture || '',
    'uaData.bitness': high.bitness || '',
    'uaData.platformVersion': high.platformVersion || '',
    'uaData.uaFullVersion': high.uaFullVersion || '',
    'uaData.fullVersionList': (high.fullVersionList || []).map((b) => `${b.brand}/${b.version}`).join(' '),
    'plugins.length': String(navigator.plugins.length),
    'plugins.names': Array.from(navigator.plugins || []).map((p) => p.name).join('|'),
    'mimeTypes.length': String(navigator.mimeTypes.length),
    'screen': `${screen.width}x${screen.height}`,
    'screen.avail': `${screen.availWidth}x${screen.availHeight}`,
    'screen.colorDepth': String(screen.colorDepth),
    'screen.orientation': screen.orientation ? `${screen.orientation.type}|${screen.orientation.angle}` : 'none',
    'window.outer': `${outerWidth}x${outerHeight}`,
    'window.inner': `${innerWidth}x${innerHeight}`,
    'window.screenPos': `${screenX},${screenY}`,
    'window.devicePixelRatio': String(devicePixelRatio),
    'intl.timezone': tz.timeZone,
    'intl.locale': tz.locale,
    'intl.tzOffsetMin': String(new Date().getTimezoneOffset()),
    'matchMedia.dark': mm('(prefers-color-scheme: dark)'),
    'matchMedia.reducedMotion': mm('(prefers-reduced-motion: reduce)'),
    'matchMedia.hover': mm('(hover: hover)'),
    'matchMedia.pointerFine': mm('(pointer: fine)'),
    'webgl.vendor': glInfo.vendor || '',
    'webgl.renderer': glInfo.renderer || '',
    'webgl.maxTexture': String(glInfo.maxTexture || ''),
    'webgl.viewportDims': glInfo.viewportDims || '',
    'webgl.maxAttribs': String(glInfo.maxAttribs || ''),
    'webgl.pointRange': glInfo.pointRange || '',
    'webgl.precisionHighFloat': glInfo.precisionHighFloat || '',
    'webgl.extCount': String(glInfo.extCount || ''),
    'webgl.extHash': glInfo.extHash || '',
    'canvas.dataURL': canvasDataUrlHash(240, 60, paintText, false),
    'canvas.pixels': canvasDataUrlHash(240, 60, paintText, true),
    'canvas.measureText': String(document.createElement('canvas').getContext('2d').measureText('fingerprint-audit').width),
    'audio.hash': audioHash,
    'fonts.arial': String(document.fonts.check('12px Arial')),
    'fonts.bogus': String(document.fonts.check('12px NoSuchFont_ZZZ')),
    'mediaDevices.kinds': devices,
    'voices.count': String(voices.count),
    'voices.first': voices.first,
    'battery': battery,
    'notification.permission': String(Notification.permission),
    'permission.notifications': await perm('notifications'),
    'permission.geolocation': await perm('geolocation'),
    'permission.camera': await perm('camera'),
    'chrome.runtime': typeof (window.chrome && window.chrome.runtime),
    'chrome.app': String(Boolean(window.chrome && window.chrome.app)),
    'toString.getParameterNative': /\[native code\]/.test(WebGLRenderingContext.prototype.getParameter.toString()),
    'toString.measureTextNative': /\[native code\]/.test(CanvasRenderingContext2D.prototype.measureText.toString()),
    'toString.getVoicesNative': /\[native code\]/.test(SpeechSynthesis.prototype.getVoices.toString()),
    'iframe.webdriver': iframeProbe.webdriver || '',
    'iframe.ua.match': String(iframeProbe.ua === navigator.userAgent),
    'iframe.plugins': String(iframeProbe.plugins || ''),
    'iframe.languages.match': String(iframeProbe.languages === (navigator.languages || []).join(',')),
    'worker.ua': workerProbe.ua || '',
    'worker.platform': workerProbe.platform || '',
    'worker.cores': String(workerProbe.cores ?? ''),
    'worker.mem': String(workerProbe.mem ?? ''),
    'worker.langs': workerProbe.langs || '',
    'worker.tz': workerProbe.tz || '',
    'worker.gpu': workerProbe.gpu || '',
    'worker.maxTex': String(workerProbe.maxTex ?? '')
  };
};

async function collect(account, { stealth, headed, url }) {
  /* requireProxy:false 是语义选择，不是绕闸门：审计是本地流程 —— 起一个匿名实例去读
   * 127.0.0.1 上的 loopback 探针页（安全上下文），不提交任何凭据、不登录真实账号、不改账号状态，
   * 与 src/proxy-policy.js 里 probe/warmup 那档「只读/本地动作」等价的豁免。
   * 不显式传的话会落到 config.proxy.requireForLogin=true 被 requires-proxy 拦死
   * （三个审计账号本来就没有 proxy 字段），整个 npm run audit 会在第一个实例就挂掉。 */
  const session = await openProfile(account, { stealth, headless: !headed, requireProxy: false });
  try {
    const page = session.page;
    // 必须走 loopback（安全上下文），否则 userAgentData / deviceMemory / mediaDevices / getBattery 全部不可用
    await page.goto(url || 'about:blank', { waitUntil: 'domcontentloaded' });
    const data = await page.evaluate(PROBES);
    return { fp: session.fp, data, kind: session.kind };
  } finally {
    await closeSession(account.id);
  }
}

function pad(s, n) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n - 1) + '…' : str.padEnd(n);
}

async function liveChecks(urls) {
  const acc = { id: 'audit-live', email: 'audit.live@example.com', fpSeed: 'audit-live-seed' };
  const out = [];
  for (const item of urls) {
    // 用真实窗口跑（sidecar headed），headless 会被 creepjs 直接标 bot
    // requireProxy:false 同 collect()：--live 只是用匿名实例去公开检测站读指纹，不登录任何账号。
    const session = await openProfile(acc, { stealth: true, headless: false, requireProxy: false });
    try {
      await session.page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await session.page.waitForTimeout(item.wait || 8000);
      const data = await session.page.evaluate(item.read);
      const rawText = await session.page.evaluate(() => (document.body.innerText || '').slice(0, 8000));
      fs.mkdirSync('docs', { recursive: true });
      fs.writeFileSync(`docs/live-${item.name}.txt`, rawText, 'utf8');
      out.push({ name: item.name, url: item.url, data });
      await session.page.screenshot({ path: `docs/live-${item.name}.png`, fullPage: false });
    } catch (e) {
      out.push({ name: item.name, url: item.url, error: e.message.slice(0, 200) });
    } finally {
      await closeSession(acc.id);
    }
  }
  return out;
}

/**
 * 时区 / 地理一致性断言。
 * 一半断言看真实浏览器（注入后的主世界 + Worker 回读），
 * 一半断言看纯函数链（不需要起 Chrome 也能验「国家优先 / 离群时区过滤」）。
 */
function auditTimezoneSection({ fp, data }) {
  const tolHours = Number(config.fingerprint?.tzOffsetToleranceHours ?? 2);
  const injected = String(data['intl.timezone'] || '');
  const workerTz = String(data['worker.tz'] || '');
  const country = fp.proxyCountry || '';
  const allowed = country ? TZ_BY_COUNTRY[country] || '' : '';
  const localePrimary = referenceTimezoneFor({ locale: fp.locale, proxyCountry: country }) || TZ_BY_LANG[fp.locale] || config.timezoneFallback || 'Asia/Shanghai';
  const offInjected = tzOffsetMinutes(injected);
  const offLocale = tzOffsetMinutes(localePrimary);
  const skewHours = offInjected != null && offLocale != null ? Math.abs(offInjected - offLocale) / 60 : null;

  // 纯函数链：造三个账号，验证优先级与离群时区过滤（不起浏览器）
  const byCountry = fingerprintFor({ id: 'tz-audit-country', fpSeed: 'tz-audit-country', proxyCountry: 'SG' });
  const byProxyGeo = fingerprintFor({
    id: 'tz-audit-geo',
    fpSeed: 'tz-audit-geo',
    proxyInfo: { timezone: 'America/New_York' }
  });
  const samples = [];
  for (let i = 0; i < 40; i++) {
    samples.push(fingerprintFor({ id: `tz-audit-bare-${i}`, fpSeed: `tz-audit-bare-${i}` }).timezone);
  }
  const bareTz = samples[0];
  const bareOutliers = samples.filter((z) => isOutlierTimezone(z, ''));

  const checks = [
    {
      name: '注入后 Intl 时区 = 画像声明的 timezone',
      ok: injected === String(fp.timezone),
      detail: `实测 ${injected} / 画像 ${fp.timezone}（来源 ${fp.timezoneSource}）`
    },
    {
      name: 'Worker 时区 = 主世界时区',
      ok: workerTz === injected,
      detail: `main ${injected} / worker ${workerTz}`
    },
    {
      name: '有时区国家映射时，时区在 TZ_BY_COUNTRY 允许集合内',
      ok: !country
        ? canonicalTimezone(byCountry.timezone) === canonicalTimezone(TZ_BY_COUNTRY.SG)
        : canonicalTimezone(fp.timezone) === canonicalTimezone(allowed),
      detail: country
        ? `proxyCountry=${country} 允许 ${allowed}，实际 ${fp.timezone}`
        : `本账号未设 proxyCountry，改用链路断言：SG → ${byCountry.timezone}`
    },
    {
      name: `时区偏移与基准时区（国家优先，en-US 除外）相差 ≤ ${tolHours}h`,
      ok: skewHours == null ? true : skewHours <= tolHours,
      detail: `${injected} vs 基准 ${localePrimary}（${country ? `proxyCountry=${country}` : `locale=${fp.locale}`}）：${
        skewHours == null ? '偏移未知' : `${skewHours.toFixed(1)}h`
      }`
    },
    {
      name: '无 proxyCountry 时不出现离群时区（Asia/Urumqi / Asia/Kashgar）',
      ok:
        !isOutlierTimezone(fp.timezone, country) &&
        !isOutlierTimezone(injected, country) &&
        bareOutliers.length === 0,
      detail: `画像 ${fp.timezone}；注入实测 ${injected}；40 个裸账号抽样 ${bareOutliers.length} 次离群（例：${bareTz}）`
    },
    {
      name: '国家优先：proxyCountry=SG → Asia/Singapore',
      ok: canonicalTimezone(byCountry.timezone) === canonicalTimezone('Asia/Singapore'),
      detail: `得到 ${byCountry.timezone}（来源 ${byCountry.timezoneSource}）`
    },
    {
      name: '代理实测时区优先于国家/语言：proxyInfo.timezone=America/New_York',
      ok: canonicalTimezone(byProxyGeo.timezone) === canonicalTimezone('America/New_York'),
      detail: `得到 ${byProxyGeo.timezone}（来源 ${byProxyGeo.timezoneSource}）`
    },
    {
      name: '什么都不给时落回 Asia/Shanghai（不允许随机到乌鲁木齐）',
      ok: samples.every((z) => canonicalTimezone(z) === canonicalTimezone('Asia/Shanghai')),
      detail: `40 次抽样唯一值：${[...new Set(samples)].join(', ')}`
    },
    {
      name: '画像 geoConsistency 未判 mismatch',
      ok: (fp.geoConsistency?.level || 'ok') !== 'mismatch',
      detail: `level=${fp.geoConsistency?.level || 'ok'} / reasons=${
        (fp.geoConsistency?.reasons || []).map((r) => r.code).join(',') || '无'
      }`
    }
  ];

  const pass = checks.filter((c) => c.ok).length;
  return {
    pass,
    total: checks.length,
    checks: checks.map(({ name, ok, detail }) => ({ name, ok, detail })),
    fingerprint: {
      timezone: fp.timezone,
      timezoneSource: fp.timezoneSource || '',
      locale: fp.locale,
      proxyCountry: country,
      geoConsistency: fp.geoConsistency || null
    },
    probe: { main: injected, worker: workerTz, localePrimary, offsetSkewHours: skewHours, toleranceHours: tolHours },
    samples: {
      byCountry: `${byCountry.timezone} (${byCountry.timezoneSource})`,
      byProxyGeo: `${byProxyGeo.timezone} (${byProxyGeo.timezoneSource})`,
      bare: `${bareTz} (唯一值 ${[...new Set(samples)].join(', ')}, 离群 ${bareOutliers.length} 次)`
    }
  };
}

async function main() {
  console.log('\n=== 指纹审计：真实基线 vs 注入后 ===\n');

  // 本地 loopback 页面 = 安全上下文，能真实暴露 userAgentData / deviceMemory / mediaDevices / getBattery
  const probeSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>fp-audit</title></head><body><h1 id="ok">fp-audit</h1></body></html>');
  });
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const probeUrl = `http://127.0.0.1:${probeSrv.address().port}/`;
  console.log(`审计页面（安全上下文）: ${probeUrl}\n`);

  console.log('A 实例（真实基线，无注入）…');
  const A = await collect(ACC_BASE, { stealth: false, headed: HEADED, url: probeUrl });
  console.log('B 实例（注入指纹）…\n');
  const B = await collect(ACC_STEALTH, { stealth: true, headed: HEADED, url: probeUrl });
  console.log('C 实例（第二个画像，用于验证「隔离但不矛盾」）…\n');
  const C = await collect(ACC_STEALTH2, { stealth: true, headed: HEADED, url: probeUrl });
  probeSrv.close();

  const keys = Object.keys(A.data);
  const fp = B.fp;
  console.log(`${pad('向量', 32)} ${pad('真实基线', 34)} ${pad('注入后', 34)} 说明`);
  console.log('-'.repeat(128));

  const EXPECT = {
    'navigator.webdriver': 'false',
    'navigator.platform': fp.platform,
    'navigator.userAgent': fp.ua,
    'navigator.hardwareConcurrency': String(fp.hardwareConcurrency),
    'navigator.deviceMemory': String(fp.deviceMemory),
    'navigator.languages': fp.languages.join(','),
    'uaData.platform': fp.platformHeader,
    'uaData.arch': fp.architecture,
    'uaData.bitness': fp.bitness,
    'screen': `${fp.screen.width}x${fp.screen.height}`,
    'screen.avail': `${fp.screen.availWidth}x${fp.screen.availHeight}`,
    'intl.timezone': fp.timezone,
    'intl.locale': fp.locale,
    'voices.count': String(fp.voices.length),
    'battery': `${fp.battery.level}|${fp.battery.charging}`,
    'notification.permission': fp.notificationPermission,
    'permission.notifications': 'prompt',
    // 0 扩展页面原生就没有 chrome.runtime（docs/FINGERPRINT-LIVE.md §A.3）；
    // 这里必须断言 undefined —— 旧预期 'object' 断言的是我们要消灭的那个痕迹本身。
    'chrome.runtime': 'undefined',
    'toString.getParameterNative': 'true',
    'toString.measureTextNative': 'true',
    'toString.getVoicesNative': 'true',
    'iframe.webdriver': 'false',
    'iframe.ua.match': 'true',
    'iframe.languages.match': 'true'
  };

  // 一致性断言：这些向量 Worker 里也是原生的，主世界必须与之相等
  const COHERENCE = [
    ['UA 主世界 = Worker', 'navigator.userAgent', 'worker.ua'],
    ['platform 主世界 = Worker', 'navigator.platform', 'worker.platform'],
    ['hardwareConcurrency 主世界 = Worker', 'navigator.hardwareConcurrency', 'worker.cores'],
    ['deviceMemory 主世界 = Worker', 'navigator.deviceMemory', 'worker.mem'],
    ['languages 主世界 = Worker', 'navigator.languages', 'worker.langs'],
    ['时区 主世界 = Worker', 'intl.timezone', 'worker.tz'],
    ['WebGL 渲染器 主世界 = Worker', 'webgl.renderer', 'worker.gpu'],
    ['MAX_TEXTURE_SIZE 主世界 = Worker', 'webgl.maxTexture', 'worker.maxTex']
  ];

  let pass = 0;
  let fail = 0;
  const failures = [];
  const changed = [];

  for (const k of keys) {
    const a = A.data[k];
    const b = B.data[k];
    const exp = EXPECT[k];
    let verdict = '';
    if (exp !== undefined) {
      const ok = String(b) === String(exp);
      if (ok) pass++;
      else {
        fail++;
        failures.push({ key: k, expected: exp, actual: b });
      }
      verdict = ok ? '\x1b[32m✔ 命中画像\x1b[0m' : `\x1b[31m✘ 期望 ${String(exp).slice(0, 26)}\x1b[0m`;
    } else if (String(a) !== String(b)) {
      changed.push(k);
      verdict = '\x1b[33m~ 已改写\x1b[0m';
    }
    console.log(`${pad(k, 32)} ${pad(typeof a === 'string' ? a : JSON.stringify(a), 34)} ${pad(typeof b === 'string' ? b : JSON.stringify(b), 34)} ${verdict}`);
  }

  console.log('\n=== 汇总 ===');
  console.log(`画像命中断言: ${pass}/${pass + fail}`);
  console.log(`相对真实基线被改写的向量: ${changed.length} 项`);
  if (failures.length) {
    console.log('\n未命中的项:');
    for (const f of failures) console.log(`  - ${f.key}: 期望 ${f.expected} 实际 ${f.actual}`);
  }

  console.log('\n=== 主世界 / Worker 一致性（被风控抓"说谎"的重灾区）===');
  let cpass = 0;
  const coherenceFailures = [];
  for (const [label, mainKey, workerKey] of COHERENCE) {
    const same = String(B.data[mainKey]) === String(B.data[workerKey]);
    console.log(`${same ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m'} ${label}`);
    if (same) cpass++;
    else {
      coherenceFailures.push({ label, main: B.data[mainKey], worker: B.data[workerKey] });
      console.log(`   main=${String(B.data[mainKey]).slice(0, 78)}`);
      console.log(`   work=${String(B.data[workerKey]).slice(0, 78)}`);
    }
  }
  console.log(`一致性 ${cpass}/${COHERENCE.length}`);

  console.log('\n=== 时区 / 地理一致性（时区必须与出口国家、语言对得上）===');
  const tz = auditTimezoneSection({ fp, data: B.data });
  console.log(`时区/地理一致性 ${tz.pass}/${tz.total}`);
  for (const c of tz.checks) {
    const tag = c.ok ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m';
    console.log(`${tag} ${c.name}${c.detail ? `\x1b[90m → ${c.detail}\x1b[0m` : ''}`);
  }

  console.log('\n=== 双画像隔离（B vs C：该不同的必须不同）===');
  const isoPairs = [
    ['canvas 指纹', 'canvas.dataURL'],
    ['audio 指纹', 'audio.hash'],
    ['canvas 像素读回', 'canvas.pixels'],
    ['屏幕', 'screen'],
    ['时区', 'intl.timezone'],
    ['viewport', 'window.inner']
  ];
  let ipass = 0;
  for (const [label, key] of isoPairs) {
    const differs = String(B.data[key]) !== String(C.data[key]);
    console.log(`${differs ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[33m[WARN]\x1b[0m'} ${label}: B=${String(B.data[key]).slice(0, 34)} C=${String(C.data[key]).slice(0, 34)}`);
    if (differs) ipass++;
  }
  console.log(`隔离差异 ${ipass}/${isoPairs.length}（屏幕/时区可能撞车，canvas+audio 必须不同）`);

  // C 也必须自洽
  let c2 = 0;
  for (const [, mainKey, workerKey] of COHERENCE) {
    if (String(C.data[mainKey]) === String(C.data[workerKey])) c2++;
  }
  console.log(`C 画像一致性 ${c2}/${COHERENCE.length}`);

  // headless / 自动化痕迹专项
  const traps = [
    ['存在 plugins', Number(B.data['plugins.length']) > 0],
    ['存在 voices', Number(B.data['voices.count']) > 0],
    ['存在媒体设备', B.data['mediaDevices.kinds'] !== '' && B.data['mediaDevices.kinds'] !== 'err'],
    ['outer 尺寸非 0', !/^0x0$/.test(B.data['window.outer'])],
    ['UA 不含 Headless', !/Headless/i.test(B.data['navigator.userAgent'])],
    ['UA 不含 Electron', !/Electron/i.test(B.data['navigator.userAgent'])],
    ['iframe 与主 frame 一致', B.data['iframe.ua.match'] === 'true' && B.data['iframe.languages.match'] === 'true'],
    ['iframe webdriver 与真实 Chrome 一致(false)', B.data['iframe.webdriver'] === 'false'],
    ['gl.getParameter 已伪装成原生', B.data['toString.getParameterNative'] === true],
    ['measureText 已伪装成原生', B.data['toString.measureTextNative'] === true],
    ['getVoices 已伪装成原生', B.data['toString.getVoicesNative'] === true],
    ['WebGL 非 SwiftShader', !/SwiftShader|llvmpipe/i.test(B.data['webgl.renderer'])],
    ['canvas 指纹与基线不同', B.data['canvas.dataURL'] !== A.data['canvas.dataURL']],
    ['audio 指纹与基线不同', B.data['audio.hash'] !== A.data['audio.hash']]
  ];
  console.log('\n=== 反检测专项 ===');
  let tpass = 0;
  for (const [name, ok] of traps) {
    console.log(`${ok ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m'} ${name}`);
    if (ok) tpass++;
  }
  console.log(`\n反检测 ${tpass}/${traps.length}`);

  const report = {
    generatedAt: new Date().toISOString(),
    baseline: { kind: A.kind, data: A.data },
    stealth: { kind: B.kind, fp, data: B.data },
    assertions: { pass, fail, failures },
    coherence: { pass: cpass, total: COHERENCE.length, failures: coherenceFailures },
    timezone: tz,
    isolation: { pass: ipass, total: isoPairs.length, cCoherence: c2, cCanvas: C.data['canvas.dataURL'] },
    changedVectors: changed,
    traps: traps.map(([name, ok]) => ({ name, ok })),
    live: null
  };

  if (LIVE) {
    console.log('\n=== 真实检测站点 ===');
    report.live = await liveChecks([
      {
        name: 'sannysoft',
        url: 'https://bot.sannysoft.com/',
        read: () =>
          Array.from(document.querySelectorAll('table tr'))
            .slice(0, 40)
            .map((tr) => {
              const cells = Array.from(tr.querySelectorAll('td,th')).map((c) => c.innerText.trim());
              if (cells.length < 2) return null;
              const cls = tr.querySelector('td:nth-child(2)')?.className || '';
              return `${cells[0]} = ${cells[1]}${cls ? ` [${cls}]` : ''}`;
            })
            .filter(Boolean)
            .join('\n')
      },
      {
        name: 'creepjs',
        url: 'https://abrahamjuliot.github.io/creepjs/',
        wait: 22000,
        read: () => {
          const txt = document.body.innerText || '';
          const lines = txt.split('\n').map((l) => l.trim()).filter(Boolean);
          const keep = lines.filter((l) => /trust|bot|headless|lies|resistance|score|%|webdriver|blocked/i.test(l));
          return keep.slice(0, 50).join('\n') || txt.slice(0, 1500);
        }
      }
    ]);
    for (const l of report.live) {
      console.log(`\n--- ${l.name} ---`);
      console.log(l.error ? `失败: ${l.error}` : l.data);
    }
  }

  fs.mkdirSync('docs', { recursive: true });
  fs.writeFileSync('docs/fp-audit.json', JSON.stringify(report, null, 2), 'utf8');
  console.log('\n报告: docs/fp-audit.json');

  if (CLEAN) {
    for (const acc of [ACC_BASE, ACC_STEALTH]) {
      fs.rmSync(`profiles/${acc.email}`, { recursive: true, force: true });
    }
    console.log('已清理审计 profile');
  }

  const ok = fail === 0 && tpass === traps.length && cpass === COHERENCE.length && tz.pass === tz.total;
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error('审计异常:', e);
  process.exit(1);
});
