#!/usr/bin/env node
/**
 * 指纹自检：同一台机器上开两个不同 seed 的实例，逐项核对注入是否生效、
 * 两个画像是否真正隔离。这是这套工具最需要被验证的一环。
 *
 *   node scripts/selftest.js            # 无头
 *   node scripts/selftest.js --headed   # 可见窗口
 */
import { config, ensureRuntimeDirs, bootstrapSettings } from '../src/config.js';
import { openProfile, closeSession } from '../src/browser.js';
import { fingerprintFor } from '../src/fingerprint.js';
import { totp } from '../src/totp.js';

bootstrapSettings();
ensureRuntimeDirs();

const headed = process.argv.includes('--headed');

const PROBES = async () => {
  const audioHash = await (async () => {
    try {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OAC) return null;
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
    } catch {
      return null;
    }
  })();

  return {
    webdriver: navigator.webdriver,
    platform: navigator.platform,
    language: navigator.language,
    languages: (navigator.languages || []).join(','),
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    maxTouchPoints: navigator.maxTouchPoints,
    ua: navigator.userAgent,
    uaDataPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
    uaDataBrands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => `${b.brand}/${b.version}`).join(' ') : null,
    vendor: navigator.vendor,
    plugins: navigator.plugins ? navigator.plugins.length : 0,
    screen: typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : null,
    avail: `${screen.availWidth}x${screen.availHeight}`,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    chrome: typeof window.chrome,
    webglVendor: (() => {
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      } catch {
        return null;
      }
    })(),
    webglRenderer: (() => {
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      } catch {
        return null;
      }
    })(),
    canvasHash: (() => {
      try {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 60;
        const ctx = c.getContext('2d');
        ctx.textBaseline = 'top';
        ctx.font = '16px Arial';
        ctx.fillStyle = '#f60';
        ctx.fillRect(0, 0, 120, 24);
        ctx.fillStyle = '#069';
        ctx.fillText('sidecar fingerprint', 2, 4);
        const d = c.toDataURL();
        let h = 0;
        for (let i = 0; i < d.length; i++) h = (Math.imul(h, 31) + d.charCodeAt(i)) | 0;
        return (h >>> 0).toString(16);
      } catch {
        return null;
      }
    })(),
    audioHash,
    hasChromeRuntime: Boolean(window.chrome && window.chrome.runtime)
  };
};

async function probe(account) {
  /* 自检只开一个匿名实例读 about:blank 上的指纹向量，不登录、不提交凭据、不碰账号状态 ——
   * 与 src/proxy-policy.js 的 probe 类动作同性质，所以显式 requireProxy:false。
   * 两个自检账号（selftest-a/b）都没有 proxy 字段，不豁免会直接撞上
   * config.proxy.requireForLogin=true，在第一个实例就抛「该账号未配置代理」。 */
  const session = await openProfile(account, { headless: !headed, requireProxy: false });
  try {
    const page = session.page;
    await page.goto('about:blank');
    const data = await page.evaluate(PROBES);
    return { fp: session.fp, data, kind: session.kind };
  } finally {
    await closeSession(account.id);
  }
}

function row(label, a, b) {
  const same = String(a) === String(b);
  const mark = same ? '\x1b[33m=\x1b[0m' : '\x1b[32m≠\x1b[0m';
  console.log(`${mark} ${label.padEnd(20)} ${String(a).slice(0, 46).padEnd(48)} ${String(b).slice(0, 46)}`);
}

async function main() {
  console.log('\n=== TOTP 自检 ===');
  // RFC 6238 附录 B 测试向量（SHA1, 8 位, 时间 59s）: 94287082
  const vec = totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { digits: 8, at: 59000 });
  console.log(`RFC6238 T=59s => ${vec} ${vec === '94287082' ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}`);

  const accA = {
    id: 'selftest-a',
    email: 'selftest.a@example.com',
    fpSeed: 'seed-alpha-0001',
    totp: ''
  };
  const accB = {
    id: 'selftest-b',
    email: 'selftest.b@example.com',
    fpSeed: 'seed-bravo-0002',
    totp: ''
  };

  console.log('\n=== 打开实例 A ===');
  const A = await probe(accA);
  console.log('=== 打开实例 B ===');
  const B = await probe(accB);

  console.log(`\n启动方式: A=${A.kind} B=${B.kind}\n`);
  console.log('对照项                 A 实例' + ' '.repeat(40) + 'B 实例');
  console.log('-'.repeat(120));
  for (const key of Object.keys(A.data)) {
    row(key, A.data[key], B.data[key]);
  }

  console.log('\n=== 断言 ===');
  const diffKeys = Object.keys(A.data).filter((k) => String(A.data[k]) !== String(B.data[k]));
  const checks = [
    ['webdriver 已隐藏', A.data.webdriver === undefined || A.data.webdriver === false || A.data.webdriver === null],
    ['navigator.platform 与画像一致', A.data.platform === A.fp.platform],
    ['语言列表与画像一致', A.data.languages === A.fp.languages.join(',')],
    ['时区与画像一致', A.data.timezone === A.fp.timezone],
    ['屏幕尺寸与画像一致', A.data.screen === `${A.fp.screen.width}x${A.fp.screen.height}`],
    ['WebGL 渲染器未被乱改（spoof 关闭时保持真实）', A.fp.webgl.spoof ? A.data.webglRenderer === A.fp.webgl.renderer : true],
    ['UA 与画像一致', A.data.ua === A.fp.ua],
    ['chrome.runtime 存在', A.data.hasChromeRuntime === true],
    ['两实例画像差异项 >= 3', diffKeys.length >= 3],
    ['两实例 canvas 指纹不同', A.data.canvasHash !== B.data.canvasHash],
    ['两实例音频指纹不同', A.data.audioHash !== B.data.audioHash]
  ];
  console.log(`差异项: ${diffKeys.join(', ')}`);
  let pass = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m'} ${name}`);
    if (ok) pass++;
  }
  console.log(`\n通过 ${pass}/${checks.length}`);
  process.exit(pass === checks.length ? 0 : 1);
}

main().catch((e) => {
  console.error('自检异常:', e);
  process.exit(1);
});
