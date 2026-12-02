import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from './config.js';
import { seed32, slugSeed, rng, pick, randInt } from './util/prng.js';

/* ------------------------------------------------------------------ *
 * Chrome 主版本探测：UA 大版本必须与本机真实 Chrome 对齐，
 * 否则 sec-ch-ua / UA / navigator.userAgentData 三处互相打架。
 * ------------------------------------------------------------------ */
let cachedVersion = null;

/** 从 Chrome 安装目录读出真实版本（UA 大版本必须与引擎对齐，否则自相矛盾） */
export function detectChromeVersion() {
  if (cachedVersion) return cachedVersion;
  const bases = [
    'C:\\Program Files\\Google\\Chrome\\Application',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application')
  ];
  for (const base of bases) {
    try {
      const vers = fs
        .readdirSync(base)
        .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
        .sort((a, b) => {
          const pa = a.split('.').map(Number);
          const pb = b.split('.').map(Number);
          for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
          return 0;
        });
      if (vers.length) {
        cachedVersion = { major: parseInt(vers[0].split('.')[0], 10), full: vers[0] };
        return cachedVersion;
      }
    } catch {
      /* 继续找下一个目录 */
    }
  }
  cachedVersion = { major: 131, full: '131.0.6778.86' };
  return cachedVersion;
}

export const chromeMajor = () => config.fingerprint?.uaOverrideMajor || detectChromeVersion().major;

/* ------------------------------------------------------------------ *
 * Edge 主版本探测。写法与 detectChromeVersion() 一致：Edge 同样按版本号建子目录
 * （本机为 C:\Program Files (x86)\Microsoft\Edge\Application\158.0.4370.45\msedge.exe），
 * 取目录名里最大的四段版本号。
 *
 * 为什么必须单独探测：Edge 模式下 UA 尾部要写 `Edg/<major>.0.0.0`、brands 里要写
 * `Microsoft Edge`，而 Chrome 分支写的是 `Chrome/<major>` + `Google Chrome`。只伪造其中
 * 一处，就会出现「UA 说 Chrome、userAgentData.brands 说 Microsoft Edge」这种自相矛盾，
 * 比不做指纹还容易被识别 —— 所以版本、UA、brands 三者必须来自同一个真实安装。
 * ------------------------------------------------------------------ */
let cachedEdgeVersion = null;

/** 从 Edge 安装目录读出真实版本（UA / brands / Edg 三段必须与引擎对齐） */
export function detectEdgeVersion() {
  if (cachedEdgeVersion) return cachedEdgeVersion;
  const bases = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application',
    'C:\\Program Files\\Microsoft\\Edge\\Application',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application')
  ];
  for (const base of bases) {
    try {
      const vers = fs
        .readdirSync(base)
        .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
        .sort((a, b) => {
          const pa = a.split('.').map(Number);
          const pb = b.split('.').map(Number);
          for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
          return 0;
        });
      if (vers.length) {
        cachedEdgeVersion = { major: parseInt(vers[0].split('.')[0], 10), full: vers[0] };
        return cachedEdgeVersion;
      }
    } catch {
      /* 继续找下一个目录 */
    }
  }
  // 没装 Edge 时的兜底：与本机实测版本同步（158.0.4370.45）。装好 Edge 后上面的探测优先。
  cachedEdgeVersion = { major: 158, full: '158.0.4370.45' };
  return cachedEdgeVersion;
}

export const edgeMajor = () => config.fingerprint?.uaOverrideMajor || detectEdgeVersion().major;

/**
 * 这张画像该按哪个浏览器渲染：edge 或 chrome。
 * 优先级：account.browser > account.browserMode（账号级/调用级覆盖）> config.browserMode。
 * 'sidecar' | 'attach' | 'chrome' | 'chromium' 一律归到 chrome —— 它们都是 Chromium 内核的
 * 自启/接管路径，指纹仍是 Chrome 那份。
 */
export function browserKindOf(account = {}) {
  const raw = String(account.browser || account.browserMode || config.browserMode || '').toLowerCase();
  return raw === 'edge' || raw === 'msedge' ? 'edge' : 'chrome';
}

/**
 * Edge 的 brands —— **实测值**，不是猜的：
 *   本机 Edge 158.0.4370.45（C:\Program Files (x86)\Microsoft\Edge\Application），
 *   scripts/test-edge.sh --live 通过 CDP 读到的原生顺序与取值为
 *     ["Chromium/158", "Not.A/Brand/24", "Microsoft Edge/158"]
 *   高熵 fullVersionList：["Chromium/158.0.8127.89", "Not.A/Brand/24.0.0.0", "Microsoft Edge/158.0.4370.45"]
 *
 * 两个容易写错的点（按 Chrome 的老印象写就会自相矛盾）：
 *   1. 顺序是 Chromium → GREASE → Microsoft Edge，不是先 GREASE；
 *   2. GREASE 品牌名是 `Not.A/Brand`、版本 24（由主版本派生），不是 `Not_A Brand` / 99。
 *      换 Edge 大版本后这个 24 会变，以 scripts/test-edge.sh --live 的实测为准。
 *
 * 与 stealth.js / browser.js 的关系：两处的 fullVersionList 都是按 `b.fullVersion || b.version` 填，
 * 所以这里的 fullVersion 字段就是 high-entropy 的唯一来源。Edge 下：
 *   Not.A/Brand → 24.0.0.0（实测）；Microsoft Edge → 158.0.4370.45（实测）；
 *   Chromium → 暂与 Edge 完整版本相同。
 *
 * **已知残留 / 决定不修**（2026-12 复核）：
 *   原生 Edge 的 Chromium 项是内嵌 Chromium 的构建号（本机 158.0.8127.89），与 Edge 自己的
 *   158.0.4370.45 不同；我们只拿得到后者 —— Edge 安装目录里没有第二处版本号
 *   （libEGL.dll / libGLESv2.dll 不在 Application 树下，msedge.exe 只报 Edge 版本）。
 *   要做对只能"首次起 Edge 时从 CDP 抓一次并缓存"，那要引入运行时状态文件 + 失效/并发处理，
 *   而暴露面极小（只有手里已经有该 Edge 原生构建号的一方看得出，且头侧与 JS 侧互相一致）。
 *   ⇒ 保持现状，不再加缓存。换 Edge 大版本时用 scripts/test-edge.sh --live 看一眼即可。
 */
function edgeBrands(major, fullVersion) {
  return [
    { brand: 'Chromium', version: String(major), fullVersion },
    { brand: 'Not.A/Brand', version: '24', fullVersion: '24.0.0.0' },
    { brand: 'Microsoft Edge', version: String(major), fullVersion }
  ];
}

/**
 * Chrome 的 GREASE 品牌：**实测值**，不是猜的。
 * 本机 Chrome 157.0.8103.81 原生 `navigator.userAgentData.brands`（docs/fingerprint-live/baseline-native.json）：
 *   [{Not-A.Brand, 99}, {Google Chrome, 157}, {Chromium, 157}]
 *   fullVersionList：{Not-A.Brand, 99.0.0.0} / {Google Chrome, 157.0.8103.81} / {Chromium, 157.0.8103.81}
 *
 * 旧实现三处都错，且是「HTTP 头 + JS 一起错」：
 *   1. 品牌名写成 `Not_A Brand`（下划线，那是 Chrome 1xx 早期/旧文档的形态），原生是 `Not-A.Brand`（带点）；
 *   2. 版本随机取 8..24，原生是固定的 `99`；
 *   3. 顺序是 GREASE → Google Chrome → Chromium，不是 Not_A Brand → Chromium → Google Chrome。
 * GREASE 品牌名/版本是 Chrome 按主版本固定映射的，换主版本后以 baseline 重测为准。
 */
const CHROME_GREASE = { brand: 'Not-A.Brand', version: '99', fullVersion: '99.0.0.0' };

function chromeBrands(major, fullVersion) {
  return [
    { ...CHROME_GREASE },
    { brand: 'Google Chrome', version: String(major), fullVersion },
    { brand: 'Chromium', version: String(major), fullVersion }
  ];
}

/* ------------------------------------------------------------------ *
 * 画像素材池
 * ------------------------------------------------------------------ */
const PLATFORMS = [
  {
    key: 'win',
    platform: 'Win32',
    platformHeader: 'Windows',
    uaPlatform: '"Windows"',
    // UA-CH platformVersion：**必须**与真实 Windows 版本一致。
    // 实测（docs/fingerprint-live/baseline-native.json）：本机 Windows 11 26H2 (Build 26300.9974)
    //   原生值是 `19.0.0`；旧实现写死 `10.0.0`（Windows 10 的值）⇒ HTTP 头
    //   sec-ch-ua-platform-version 一起错；而 Worker / ServiceWorker 里注入覆盖不到，
    //   仍是原生 `19.0.0`，主世界与 Worker 当场打架（creepjs 同一页打印 Windows 10 与 Windows 11）。
    // Windows 11 的平台版本随功能更新递增（不是固定值），换系统大版本后用 baseline 重测再改。
    osVersion: '19.0.0',
    ua: (m) =>
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    // Edge 模板：尾部多一个 Edg/<major>.0.0.0，Chrome/<major> 段保留（Edge 就是 Chromium）。
    // 现代 Edge 的 UA 折叠后 Chrome 段与 Edg 段主版本号相同，所以两处都用 m。
    edgeUa: (m) =>
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36 Edg/${m}.0.0.0`,
    screens: [
      [1920, 1080],
      [1536, 864],
      [2560, 1440],
      [1366, 768],
      [1440, 900]
    ],
    gpus: [
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)']
    ]
  },
  {
    key: 'mac',
    platform: 'MacIntel',
    platformHeader: 'macOS',
    uaPlatform: '"macOS"',
    osVersion: '14.5.0',
    ua: (m) =>
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    edgeUa: (m) =>
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36 Edg/${m}.0.0.0`,
    screens: [
      [1728, 1117],
      [2560, 1440],
      [1512, 982],
      [1920, 1080]
    ],
    gpus: [
      ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'],
      ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics 640 Direct3D11 vs_5_0 ps_5_0, D3D11)']
    ]
  }
];

// 关键：必须与 --lang 实际产生的列表一致（worker 里 WorkerNavigator.languages 是原生的，
// 主世界多塞一个 'en' 就会和 worker 对不上，这类不一致比指纹重复更致命）
const LANG_SETS = {
  'zh-CN': ['zh-CN', 'zh'],
  'en-US': ['en-US', 'en'],
  'ja-JP': ['ja-JP', 'ja'],
  'zh-TW': ['zh-TW', 'zh'],
  'ko-KR': ['ko-KR', 'ko']
};

/* ------------------------------------------------------------------ *
 * 时区 / 地理一致性
 *
 * 铁律：时区、语言、出口 IP 必须指向同一个地方。
 * 旧实现用 pick() 在语言候选里随机 —— zh-CN 有 1/3 概率抽到 Asia/Urumqi，
 * 于是就有了 docs/live-creepjs.txt 里那组自证矛盾的画像：
 *   Timezone  GMT+06:00 / Asia,Urumqi
 *   Intl      zh-CN
 *   WebRTC    34.143.254.131（GCP 新加坡段）
 * 现在：语言只提供「主时区」兜底，多样性交给代理国家（TZ_BY_COUNTRY）提供。
 * ------------------------------------------------------------------ */
export const TZ_BY_LANG = {
  'zh-CN': 'Asia/Shanghai',
  'zh-TW': 'Asia/Taipei',
  'en-US': 'America/New_York',
  'ja-JP': 'Asia/Tokyo',
  'ko-KR': 'Asia/Seoul'
};

export const TZ_BY_COUNTRY = {  CN: 'Asia/Shanghai',
  HK: 'Asia/Hong_Kong',
  TW: 'Asia/Taipei',
  SG: 'Asia/Singapore',
  MY: 'Asia/Kuala_Lumpur',
  TH: 'Asia/Bangkok',
  VN: 'Asia/Ho_Chi_Minh',
  ID: 'Asia/Jakarta',
  PH: 'Asia/Manila',
  IN: 'Asia/Kolkata',
  JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul',
  AU: 'Australia/Sydney',
  NZ: 'Pacific/Auckland',
  GB: 'Europe/London',
  IE: 'Europe/Dublin',
  DE: 'Europe/Berlin',
  FR: 'Europe/Paris',
  NL: 'Europe/Amsterdam',
  ES: 'Europe/Madrid',
  IT: 'Europe/Rome',
  PL: 'Europe/Warsaw',
  RU: 'Europe/Moscow',
  TR: 'Europe/Istanbul',
  AE: 'Asia/Dubai',
  IL: 'Asia/Jerusalem',
  BR: 'America/Sao_Paulo',
  AR: 'America/Argentina/Buenos_Aires',
  MX: 'America/Mexico_City',
  CL: 'America/Santiago',
  CO: 'America/Bogota',
  CA: 'America/Toronto',
  US: 'America/New_York',
  ZA: 'Africa/Johannesburg',
  NG: 'Africa/Lagos',
  EG: 'Africa/Cairo',
  UA: 'Europe/Kiev'
};

export const LANG_BY_COUNTRY = {
  CN: 'zh-CN',
  HK: 'zh-TW',
  TW: 'zh-TW',
  SG: 'en-US',
  JP: 'ja-JP',
  KR: 'ko-KR',
  US: 'en-US',
  CA: 'en-US',
  GB: 'en-US',
  DE: 'en-US',
  FR: 'en-US',
  NL: 'en-US',
  AU: 'en-US'
};

/* 多时区国家的补充映射：主表每国只留一个代表时区，
 * 这里补齐同国其他常用时区，避免把合法的 America/Chicago 误判成「别国时区」。 */
const TZ_EXTRA_COUNTRY = {
  US: [
    'America/Chicago',
    'America/Los_Angeles',
    'America/Denver',
    'America/Phoenix',
    'America/Anchorage',
    'Pacific/Honolulu'
  ],
  CA: ['America/Vancouver', 'America/Edmonton', 'America/Winnipeg', 'America/Halifax'],
  AU: ['Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth', 'Australia/Adelaide'],
  BR: ['America/Fortaleza', 'America/Manaus', 'America/Recife'],
  RU: ['Asia/Novosibirsk', 'Asia/Yekaterinburg', 'Asia/Vladivostok'],
  ES: ['Atlantic/Canary'],
  PT: ['Atlantic/Azores'],
  NZ: ['Pacific/Chatham'],
  CN: ['Asia/Urumqi', 'Asia/Kashgar', 'Asia/Chongqing', 'Asia/Harbin'] // 大陆离群时区，见下一张表
};

/* 离群时区：语法合法，但与该国主时区差好几个小时，和出口 IP 摆在一起就是自证矛盾
 * （「乌鲁木齐 GMT+6」出现在新加坡出口上 = 铁证）。
 * 只用于**自动选择**环节的过滤；账号显式 timezone 会保留原值，但会被 geoConsistency 标出来。 */
const TZ_OUTLIERS_BY_COUNTRY = {
  CN: ['Asia/Urumqi', 'Asia/Kashgar', 'Asia/Chongqing', 'Asia/Harbin', 'PRC']
};

/* 历史别名 → 主表写法（不同 ICU 版本 resolvedOptions 返回的规范化结果不一致） */
const TZ_ALIAS = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Kashgar': 'Asia/Urumqi',
  'Europe/Kyiv': 'Europe/Kiev',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires'
};

const tzCanonCache = new Map();

/** 校验并规范化 IANA 名；非法返回 null（Intl 会抛 RangeError） */
export function canonicalTimezone(tz) {
  const raw = String(tz ?? '').trim();
  if (!raw) return null;
  if (tzCanonCache.has(raw)) return tzCanonCache.get(raw);
  let out = null;
  try {
    out = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone || null;
    if (out && TZ_ALIAS[out]) out = TZ_ALIAS[out];
    if (out && TZ_ALIAS[raw]) out = TZ_ALIAS[raw];
  } catch {
    out = null;
  }
  tzCanonCache.set(raw, out);
  return out;
}

/** 是否是合法 IANA 时区名 */
export const isValidTimeZone = (tz) => Boolean(canonicalTimezone(tz));

/** 该时区在指定时刻的 UTC 偏移（分钟）；非法返回 null */
export function tzOffsetMinutes(tz, at = new Date()) {
  const zone = canonicalTimezone(tz);
  if (!zone) return null;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    const p = {};
    for (const part of dtf.formatToParts(at)) if (part.type !== 'literal') p[part.type] = part.value;
    const asUTC = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour) % 24,
      Number(p.minute),
      Number(p.second)
    );
    const sec = Math.floor(at.getTime() / 1000) * 1000;
    return Math.round((asUTC - sec) / 60000);
  } catch {
    return null;
  }
}

/** 时区 → 国家码（主表 + 补充表）；未知返回 '' */
export function countryOfTimezone(tz) {
  const zone = canonicalTimezone(tz);
  if (!zone) return '';
  for (const [cc, main] of Object.entries(TZ_BY_COUNTRY)) {
    if (canonicalTimezone(main) === zone) return cc;
  }
  for (const [cc, list] of Object.entries(TZ_EXTRA_COUNTRY)) {
    if (list.some((z) => canonicalTimezone(z) === zone)) return cc;
  }
  return '';
}

/** 该语言的主时区（永不离群）；非法 locale 时退回 timezoneFallback */
export function tzPrimaryForLocale(locale) {
  return (
    canonicalTimezone(TZ_BY_LANG[locale]) ||
    canonicalTimezone(config.timezoneFallback) ||
    canonicalTimezone('Asia/Shanghai') ||
    'Asia/Shanghai'
  );
}

/**
 * 偏移比对的基准时区：
 *   - 有国家 → 用该国主时区（这才是「出口 IP 该在哪」）
 *   - 否则用 locale 主时区，但 en-US 例外：LANG_BY_COUNTRY 把 SG/DE/FR/NL/AU 等统一映射成
 *     en-US，它只是「非中文区」的占位语言，不代表用户在美国，拿它当基准会大面积误报。
 */
export function referenceTimezoneFor({ locale, proxyCountry } = {}) {
  const countryTz = canonicalTimezone(TZ_BY_COUNTRY[proxyCountry]);
  if (countryTz) return countryTz;
  if (locale && locale !== 'en-US') return canonicalTimezone(TZ_BY_LANG[locale]);
  return null;
}

/** 离群时区判定：与中国大陆主时区不一致的那批（Urumqi/Kashgar…），可被 config.fingerprint.timezoneOutliers 扩展 */
export function isOutlierTimezone(tz, country = '') {
  const zone = canonicalTimezone(tz);
  if (!zone) return false;
  const extra = Array.isArray(config.fingerprint?.timezoneOutliers) ? config.fingerprint.timezoneOutliers : [];
  const raw = [...(TZ_OUTLIERS_BY_COUNTRY.CN || []), ...(TZ_OUTLIERS_BY_COUNTRY[country] || []), ...extra];
  // 注意：'PRC' / 'Asia/Chongqing' / 'Asia/Harbin' 都会被规范化成 Asia/Shanghai，
  // 与主时区相同的别名必须先剔掉，否则会把上海本身判成离群。
  const main = canonicalTimezone(TZ_BY_COUNTRY.CN);
  const list = raw.map((z) => canonicalTimezone(z)).filter((z) => z && z !== main);
  if (list.includes(zone)) return true;
  // 国家已知且只有唯一主时区时，同国的其他时区一律算离群
  if (country === 'CN' && countryOfTimezone(zone) === 'CN' && zone !== main) return true;
  return false;
}

/** locale 的语言是不是该国家的主语言；无法判定返回 null（不参与结论） */
function languageMatchesCountry(locale, country) {
  if (!locale || !country) return null;
  const expected = LANG_BY_COUNTRY[country];
  if (!expected) return null;
  return String(locale).slice(0, 2).toLowerCase() === String(expected).slice(0, 2).toLowerCase();
}

/**
 * 时区选择链（严格优先级）：
 *   account.timezone > config.fingerprint.forceTimezone（运维显式覆盖，等同账号级意图）
 *   > proxyInfo.timezone（代理体检实测，校验 IANA）> TZ_BY_COUNTRY[proxyCountry]
 *   > TZ_BY_LANG 主时区 > timezoneFallback
 * 自动分支遇到离群时区（Asia/Urumqi 一类）直接跳过，不给「1/3 概率抽到乌鲁木齐」留缝。
 */
export function resolveTimezone(account = {}, locale) {
  const country = account.proxyCountry || '';
  const chain = [
    ['account', account.timezone, false],
    ['config', config.fingerprint?.forceTimezone, false],
    ['proxyGeo', account.proxyInfo?.timezone, true],
    ['country', TZ_BY_COUNTRY[country], true],
    ['lang', TZ_BY_LANG[locale], true],
    ['fallback', config.timezoneFallback, true]
  ];
  for (const [source, raw, guard] of chain) {
    const zone = canonicalTimezone(raw);
    if (!zone) continue; // 非法 IANA：静默跳过，交给下一级
    if (guard && isOutlierTimezone(zone, country)) continue;
    return { timezone: zone, source };
  }
  const hard = canonicalTimezone('Asia/Shanghai') || 'Asia/Shanghai';
  return { timezone: hard, source: 'hardFallback' };
}

/**
 * 地理自洽度：只做「描述」，不改画像。
 * 判定规则（见 docs/FINGERPRINT.md）：
 *   mismatch —— 时区国家 ≠ 代理国家；locale 主语言 ≠ 代理国家主语言
 *   warn     —— 时区国家 ≠ locale 主语言归属；时区偏移与基准时区相差 > 容差；离群时区
 *   ok       —— 无 reason
 * 结构：{ ok, level: 'ok'|'warn'|'mismatch', reasons: [{ code, level, detail }] }
 */
export function geoConsistencyOf({ timezone, locale, proxyCountry = '' } = {}) {
  const tz = canonicalTimezone(timezone) || String(timezone || '');
  const tzCountry = countryOfTimezone(tz);
  const refTz = referenceTimezoneFor({ locale, proxyCountry });
  const tolHours = Number(config.fingerprint?.tzOffsetToleranceHours ?? 2);
  const reasons = [];
  const add = (code, level, detail) => reasons.push({ code, level, detail });

  if (proxyCountry && tzCountry && tzCountry !== proxyCountry) {
    add('tz_country_mismatch', 'mismatch', `时区 ${tz} 属于 ${tzCountry}，代理国家却是 ${proxyCountry}`);
  }

  if (proxyCountry && languageMatchesCountry(locale, proxyCountry) === false) {
    add(
      'locale_country_mismatch',
      'mismatch',
      `locale ${locale} 不是 ${proxyCountry} 的主语言（应为 ${LANG_BY_COUNTRY[proxyCountry] || '未知'}）`
    );
  }

  if (tzCountry && languageMatchesCountry(locale, tzCountry) === false) {
    add(
      'tz_locale_mismatch',
      'warn',
      `时区位于 ${tzCountry}（主语言 ${LANG_BY_COUNTRY[tzCountry] || '未知'}），locale 却是 ${locale}`
    );
  }

  const off = tzOffsetMinutes(tz);
  const refOff = refTz ? tzOffsetMinutes(refTz) : null;
  if (off != null && refOff != null) {
    const skew = Math.abs(off - refOff) / 60;
    if (skew > tolHours) {
      add(
        'tz_offset_vs_locale',
        'warn',
        `${tz} 偏移 ${(off / 60).toFixed(1)}h，基准时区 ${refTz} 偏移 ${(refOff / 60).toFixed(1)}h，相差 ${skew.toFixed(1)}h > ${tolHours}h`
      );
    }
  }

  if (isOutlierTimezone(tz, proxyCountry)) {
    add('tz_outlier', 'warn', `${tz} 是离群时区（与主时区不一致，易与出口 IP 自证矛盾）`);
  }

  const level = reasons.some((r) => r.level === 'mismatch') ? 'mismatch' : reasons.length ? 'warn' : 'ok';
  return { ok: level === 'ok', level, reasons };
}

/* ------------------------------------------------------------------ *
 * GPU 分档参数：WebGL 的 MAX_* / 精度 / 扩展列表必须和渲染器串自洽，
 * 否则 creepjs 一类脚本会拿「NVIDIA 的串 + Intel 的 MAX_TEXTURE_SIZE」直接判假。
 * ------------------------------------------------------------------ */
const EXT_D3D = [
  'ANGLE_instanced_arrays', 'EXT_blend_minmax', 'EXT_clip_control', 'EXT_color_buffer_half_float',
  'EXT_depth_clamp', 'EXT_disjoint_timer_query', 'EXT_float_blend', 'EXT_frag_depth',
  'EXT_polygon_offset_clamp', 'EXT_shader_texture_lod', 'EXT_texture_compression_bptc',
  'EXT_texture_compression_rgtc', 'EXT_texture_filter_anisotropic', 'EXT_texture_mirror_clamp_to_edge',
  'EXT_sRGB', 'KHR_parallel_shader_compile', 'OES_element_index_uint', 'OES_fbo_render_mipmap',
  'OES_standard_derivatives', 'OES_texture_float', 'OES_texture_float_linear', 'OES_texture_half_float',
  'OES_texture_half_float_linear', 'OES_vertex_array_object', 'WEBGL_blend_func_extended',
  'WEBGL_color_buffer_float', 'WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb',
  'WEBGL_debug_renderer_info', 'WEBGL_debug_shaders', 'WEBGL_depth_texture', 'WEBGL_draw_buffers',
  'WEBGL_lose_context', 'WEBGL_multi_draw', 'WEBGL_polygon_mode'
];

const EXT_METAL = EXT_D3D.filter((e) => !['WEBGL_polygon_mode', 'EXT_polygon_offset_clamp'].includes(e)).concat([
  'WEBGL_provoking_vertex'
]);

const GPU_TIERS = {
  nvidia_mid: {
    maxTextureSize: 16384, maxRenderbufferSize: 16384, maxViewport: [16384, 16384],
    maxVertexAttribs: 16, maxVertexUniformVectors: 4095, maxVaryingVectors: 30,
    maxFragmentUniformVectors: 1023, maxCombinedTextureImageUnits: 32,
    maxTextureImageUnits: 16, maxVertexTextureImageUnits: 16,
    aliasedLineWidthRange: [1, 1], aliasedPointSizeRange: [1, 1024],
    maxCubeMapTextureSize: 16384, maxCombinedUniformVectors: 4096,
    extensions: EXT_D3D
  },
  intel_low: {
    maxTextureSize: 16384, maxRenderbufferSize: 16384, maxViewport: [32767, 32767],
    maxVertexAttribs: 16, maxVertexUniformVectors: 1024, maxVaryingVectors: 31,
    maxFragmentUniformVectors: 1024, maxCombinedTextureImageUnits: 32,
    maxTextureImageUnits: 16, maxVertexTextureImageUnits: 16,
    aliasedLineWidthRange: [1, 1], aliasedPointSizeRange: [1, 256],
    maxCubeMapTextureSize: 16384, maxCombinedUniformVectors: 1024,
    extensions: EXT_D3D
  },
  amd_mid: {
    maxTextureSize: 16384, maxRenderbufferSize: 16384, maxViewport: [16384, 16384],
    maxVertexAttribs: 16, maxVertexUniformVectors: 4095, maxVaryingVectors: 32,
    maxFragmentUniformVectors: 1023, maxCombinedTextureImageUnits: 32,
    maxTextureImageUnits: 16, maxVertexTextureImageUnits: 16,
    aliasedLineWidthRange: [1, 1], aliasedPointSizeRange: [1, 8192],
    maxCubeMapTextureSize: 16384, maxCombinedUniformVectors: 4096,
    extensions: EXT_D3D
  },
  apple_metal: {
    maxTextureSize: 16384, maxRenderbufferSize: 16384, maxViewport: [16384, 16384],
    maxVertexAttribs: 16, maxVertexUniformVectors: 1024, maxVaryingVectors: 30,
    maxFragmentUniformVectors: 1024, maxCombinedTextureImageUnits: 32,
    maxTextureImageUnits: 16, maxVertexTextureImageUnits: 16,
    aliasedLineWidthRange: [1, 1], aliasedPointSizeRange: [1, 511],
    maxCubeMapTextureSize: 16384, maxCombinedUniformVectors: 1024,
    extensions: EXT_METAL
  }
};

export function gpuParams(renderer = '') {
  const r = String(renderer);
  if (/Apple|Metal/i.test(r)) return GPU_TIERS.apple_metal;
  if (/AMD|Radeon/i.test(r)) return GPU_TIERS.amd_mid;
  if (/Intel|UHD|Iris/i.test(r)) return GPU_TIERS.intel_low;
  return GPU_TIERS.nvidia_mid;
}

// 着色器精度：所有桌面 ANGLE 后端一致（highp 全支持）
for (const tier of Object.values(GPU_TIERS)) {
  tier.shaderPrecision = {
    vertex: [127, 127, 23],
    fragment: [
      [127, 127, 23],
      [127, 127, 23],
      [127, 127, 23]
    ]
  };
}

/* ------------------------------------------------------------------ *
 * 语音 / 设备 / 电池：headless 里这些全是空数组，是最廉价的判头依据
 * ------------------------------------------------------------------ */
const VOICES_WIN = [
  { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true },
  { name: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true },
  { name: 'Google 普通话（中国大陆）', lang: 'zh-CN', localService: false },
  { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true },
  { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
  { name: 'Google US English', lang: 'en-US', localService: false }
];

const VOICES_MAC = [
  { name: 'Ting-Ting', lang: 'zh-CN', localService: true },
  { name: 'Mei-Jia', lang: 'zh-TW', localService: true },
  { name: 'Samantha', lang: 'en-US', localService: true },
  { name: 'Alex', lang: 'en-US', localService: true },
  { name: 'Google 普通话（中国大陆）', lang: 'zh-CN', localService: false }
];

function hexId(rand, len = 32) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[randInt(rand, 0, 15)];
  return out;
}

function buildVoices(rand, platKey, locale) {
  const base = platKey === 'mac' ? VOICES_MAC : VOICES_WIN;
  const ordered = [...base].sort((a, b) => {
    const sa = a.lang.startsWith(locale.slice(0, 2)) ? 0 : 1;
    const sb = b.lang.startsWith(locale.slice(0, 2)) ? 0 : 1;
    return sa - sb;
  });
  return ordered.map((v, i) => ({
    voiceURI: v.name,
    name: v.name,
    lang: v.lang,
    localService: v.localService,
    default: i === 0
  }));
}

function buildDevices(rand, platKey) {
  const audioLabel = platKey === 'mac' ? 'MacBook Pro 麦克风' : '麦克风 (Realtek(R) Audio)';
  const outLabel = platKey === 'mac' ? 'MacBook Pro 扬声器' : '扬声器 (Realtek(R) Audio)';
  const camLabel = platKey === 'mac' ? 'FaceTime HD Camera' : 'HD Webcam';
  return [
    { kind: 'audioinput', label: audioLabel, deviceId: hexId(rand, 64), groupId: hexId(rand, 64) },
    { kind: 'audiooutput', label: outLabel, deviceId: hexId(rand, 64), groupId: hexId(rand, 64) },
    { kind: 'videoinput', label: camLabel, deviceId: hexId(rand, 64), groupId: hexId(rand, 64) }
  ];
}

/* ------------------------------------------------------------------ *
 * 机器级真实值
 * hardwareConcurrency / deviceMemory 这两个向量在 Worker 里也是原生的
 * （WorkerNavigator），主世界改了、Worker 没改，一对比就是铁证。
 * 所以默认跟随真实机器：宁可少一个"人手一套硬件"的维度，也不要自相矛盾。
 * ------------------------------------------------------------------ */
let cachedMachine = null;
export function machineProfile() {
  if (cachedMachine) return cachedMachine;
  const cores = Math.max(1, Number(os.cpus()?.length) || 8);
  const totalGb = (Number(os.totalmem()) || 8 * 1024 ** 3) / 1024 ** 3;
  const buckets = [2, 4, 8, 16, 32];
  let mem = 32;
  for (const b of buckets) {
    if (totalGb <= b) {
      mem = b;
      break;
    }
  }
  cachedMachine = { cores, mem, totalGb: Math.round(totalGb) };
  return cachedMachine;
}

/* ------------------------------------------------------------------ *
 * 屏幕真值（**不伪造 screen**，路线 A）
 *
 * 为什么不再伪造：改 window.screen.width/height 只是覆写 Screen 对象的两个属性，
 * 而 matchMedia('(min-device-width:…px)') 走的是另一条原生实现 —— 页面一条媒体查询
 * 就能拿到物理屏真值。creepjs 就是这样把
 *   Screen: 1440 x 900 / touch: false
 *   CSS Media Queries: screen query: 1920 x 1080 / touch device: true
 * 印在同一屏上的（docs/FINGERPRINT-LIVE.md §2.3、§6.2）。
 * 同一个坑还有 window.screenX/Y：伪造成 0,0 之后，页面只要收一次真实 mousemove，
 * (event.screenX - event.clientX) 就能反推出窗口真实偏移，跟 0,0 对不上。
 *
 * 判断：screen 这两个维度信息量极低（1920×1080 是最常见组合之一），
 * 伪造收益≈0，自证成本极高 —— 直接用真值，媒体查询 / screenX / outer-inner 全部自动自洽。
 *
 * 探测：Windows 上取 System.Windows.Forms 的主屏 Bounds / WorkingArea，
 * 与 Chrome 上报的 CSS 像素一致（100% 缩放时逐值相同；系统缩放≠100% 时用 SC_SCREEN 覆盖）。
 *   SC_SCREEN=1920x1080x1032   # 宽 x 高 x 可用高（可选，覆盖探测结果）
 * ------------------------------------------------------------------ */
let cachedScreen = null;

export function detectNativeScreen() {
  if (cachedScreen) return cachedScreen;
  const env = String(process.env.SC_SCREEN || '').trim();
  const em = env.match(/^(\d+)x(\d+)(?:x(\d+))?$/i);
  if (em) {
    const width = Number(em[1]);
    const height = Number(em[2]);
    cachedScreen = {
      width,
      height,
      availWidth: width,
      availHeight: em[3] ? Number(em[3]) : height,
      colorDepth: 24,
      pixelDepth: 24
    };
    return cachedScreen;
  }
  if (process.platform === 'win32') {
    try {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$s=[System.Windows.Forms.Screen]::PrimaryScreen',
        '"$($s.Bounds.Width)x$($s.Bounds.Height)x$($s.WorkingArea.Width)x$($s.WorkingArea.Height)"'
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 8000,
        windowsHide: true,
        encoding: 'utf8'
      });
      const m = String(out).match(/(\d+)x(\d+)x(\d+)x(\d+)/);
      if (m) {
        cachedScreen = {
          width: Number(m[1]),
          height: Number(m[2]),
          availWidth: Number(m[3]),
          availHeight: Number(m[4]),
          colorDepth: 24,
          pixelDepth: 24
        };
        return cachedScreen;
      }
    } catch {
      /* 探测失败走下面的兜底 */
    }
  }
  if (process.platform === 'darwin') {
    try {
      // macOS：system_profiler 读主屏。Chrome 上报的是 CSS 像素（逻辑分辨率），
      // 所以优先取 "UI Looks like"（缩放后的逻辑分辨率）；Retina 主屏常常没有这一行，
      // 此时物理分辨率 ÷2 近似（macOS 默认 2x 缩放）。
      const out = execFileSync('system_profiler', ['SPDisplaysDataType'], {
        timeout: 8000,
        encoding: 'utf8'
      });
      const lines = String(out).split(/\r?\n/);
      const blocks = [];
      let cur = null;
      for (const line of lines) {
        const resM = line.match(/Resolution:\s*(\d+)\s*x\s*(\d+)(.*)$/i);
        const lookM = line.match(/UI Looks like:\s*(\d+)\s*x\s*(\d+)/i);
        if (resM) {
          if (cur) blocks.push(cur);
          cur = {
            w: Number(resM[1]),
            h: Number(resM[2]),
            retina: /retina/i.test(resM[3] || ''),
            look: null,
            main: false
          };
        }
        if (cur && lookM) cur.look = { w: Number(lookM[1]), h: Number(lookM[2]) };
        if (cur && /Main Display:\s*Yes/i.test(line)) cur.main = true;
      }
      if (cur) blocks.push(cur);
      const block = blocks.find((b) => b.main) || blocks[0];
      if (block) {
        let width;
        let height;
        if (block.look) {
          width = block.look.w;
          height = block.look.h;
        } else if (block.retina) {
          width = Math.round(block.w / 2);
          height = Math.round(block.h / 2);
        } else {
          width = block.w;
          height = block.h;
        }
        cachedScreen = {
          width,
          height,
          availWidth: width,
          availHeight: height - 25, // macOS 菜单栏约 25px；Dock 因自动隐藏设置不定，取保守值
          colorDepth: 24,
          pixelDepth: 24
        };
        return cachedScreen;
      }
    } catch {
      /* 探测失败走下面的兜底 */
    }
  }
  // 兜底：最常见的笔记本屏。宁可保守也不要编一个「比物理屏还大」的值（那会立刻被 outer/inner 打穿）
  cachedScreen = { width: 1366, height: 768, availWidth: 1366, availHeight: 728, colorDepth: 24, pixelDepth: 24 };
  return cachedScreen;
}

/* ------------------------------------------------------------------ *
 * 画像生成：同一个 accountId / fpSeed 永远得到同一套参数
 * ------------------------------------------------------------------ */
export function fingerprintFor(account) {
  const key = String(account.fpSeed || account.email || account.id);
  const seed = seed32(key);
  const rand = rng(seed);
  // 引擎身份：edge / chrome。版本、UA、brands 三处都从这一个判断走，不允许各走各的。
  const browser = browserKindOf(account);
  const ver = browser === 'edge' ? detectEdgeVersion() : detectChromeVersion();
  const major = config.fingerprint?.uaOverrideMajor || ver.major;

  // 语言：account 显式 > 强制 > 代理国家 > 全局（语言不跟着时区改，跟着国家走）
  const locale =
    account.locale ||
    config.fingerprint?.forceLocale ||
    LANG_BY_COUNTRY[account.proxyCountry] ||
    config.locale ||
    'zh-CN';

  // 时区：account > config.forceTimezone > 代理实测 proxyInfo.timezone > 国家 > 语言主时区 > fallback
  const { timezone, source: timezoneSource } = resolveTimezone(account, locale);
  const geoConsistency = geoConsistencyOf({ timezone, locale, proxyCountry: account.proxyCountry });

  // 兼容旧随机流：老实现走「无 country」分支时会 pick() 消耗一次随机数，
  // 这里补一次空转，避免升级后同一账号的屏幕 / canvas 种子整体漂移。
  if (!account.timezone && !config.fingerprint?.forceTimezone && !TZ_BY_COUNTRY[account.proxyCountry]) rand();

  // 平台：默认锁宿主机真实平台（Windows 机器 → win，macOS 机器 → mac）。
  // 原实现无条件锁 Windows，在 macOS 宿主机上会制造自证矛盾：UA 声称 Windows，
  // 而 Worker 里的 platform/GPU（ANGLE Metal）/字体全是 macOS —— 正是本系统设计上要避免的。
  // 跨平台随机（allowCrossPlatform）仍保留原行为，但在 mac 上开它同样会打破一致性。
  const allowCross = Boolean(config.fingerprint?.allowCrossPlatform);
  const hostPlat = process.platform === 'darwin' ? PLATFORMS[1] : PLATFORMS[0];
  const plat = allowCross ? (rand() < 0.24 ? PLATFORMS[1] : PLATFORMS[0]) : hostPlat;
  // 屏幕取真实值（见 detectNativeScreen() 的注释：伪造 screen 是同页可证的谎）。
  // pick(rand, plat.screens) 保留为**空转**：老实现用它从候选屏里挑一个，
  // 随机流位置一动，同一账号的 canvas / audio / text 种子就会整体漂移（等于换了一个人）。
  const nativeScreen = detectNativeScreen();
  const sw = nativeScreen.width;
  const sh = nativeScreen.height;
  pick(rand, plat.screens);
  const [gpuVendorRaw, gpuRendererRaw] = pick(rand, plat.gpus);
  // WebGL 伪装默认关闭：worker 里拿到的是真实 GPU，改了就是自曝
  const spoofWebgl = config.fingerprint?.webglSpoof === true;
  const gpuVendor = spoofWebgl ? gpuVendorRaw : '';
  const gpuRenderer = spoofWebgl ? gpuRendererRaw : '';
  const machine = machineProfile();

  const languages = LANG_SETS[locale] || [locale, 'en'];
  const ua = browser === 'edge' ? plat.edgeUa(major) : plat.ua(major);
  // randInt(rand, 8, 24) 保留为**空转**：老实现拿它当 Chrome 的 GREASE 版本（错值）。
  // 现在 GREASE 走实测固定值（CHROME_GREASE），但这次随机消耗必须保留 ——
  // 同一账号在 chrome/edge 之间切换、或升级到本版本后，后面的 canvas/audio 种子才不会整体漂移。
  randInt(rand, 8, 24);
  const brands = browser === 'edge' ? edgeBrands(major, ver.full) : chromeBrands(major, ver.full);

  // 窗口尺寸必须真的装得进真实屏：--window-size 设的是**外框**，
  // Chrome 自己的 UI（标签栏 + 地址栏 + 书签栏）在 100% 缩放下实测占 151px 竖向、16px 横向，
  // 也就是 innerHeight = outerHeight - 151。旧实现把 outer 篡改成 inner+240，空档当场对不上。
  const winWidth = Math.max(900, Math.min(sw - randInt(rand, 60, 200), sw));
  const winHeight = Math.max(640, Math.min(sh - randInt(rand, 170, 280), sh));
  const gpu = gpuParams(gpuRenderer);
  // 下面两次 randInt 是老实现给 availHeight（假值）和 outerHeight（假值）用的随机数。
  // 现在两者都取真实值，但消耗次数必须保持不变（见上面的空转说明）。
  randInt(rand, 0, 48);
  const outerJitter = randInt(rand, 74, 92);

  return {
    seed: slugSeed(key),
    seedInt: seed,
    // 这张画像按哪个浏览器渲染：'edge' | 'chrome'。UA / brands / fullVersion 都由它决定，
    // 浏览器层（browser.js）也用它决定起 msedge.exe 还是 chrome.exe。
    browser,
    ua,
    uaMajor: major,
    brands,
    fullVersion: ver.full,
    platform: plat.platform,
    platformHeader: plat.platformHeader,
    uaPlatformJson: plat.uaPlatform,
    osVersion: plat.osVersion,
    architecture: plat.key === 'mac' ? 'arm' : 'x86',
    bitness: '64',
    locale,
    languages,
    acceptLanguage: languages.join(','),
    timezone,
    // 时区是怎么来的：account | config | proxyGeo | country | lang | fallback | hardFallback
    timezoneSource,
    // 代理归属国家（未体检过就是空串）；审计要用它判断时区是否落在允许集合内
    proxyCountry: account.proxyCountry || '',
    // 时区 / locale / 代理国家 的自洽度，只描述不改值
    geoConsistency,
    screen: {
      width: sw,
      height: sh,
      availWidth: nativeScreen.availWidth,
      availHeight: nativeScreen.availHeight,
      colorDepth: nativeScreen.colorDepth || 24,
      pixelDepth: nativeScreen.pixelDepth || 24
    },
    screenOrientation: { type: 'landscape-primary', angle: 0 },
    // viewport = 传给 chrome 的 --window-size（外框），browser.js 直接读它。
    // 里面是真实内容区：innerWidth/Height 由 Chrome 自己算（横向 -16、竖向 -151），不再注入。
    viewport: { width: winWidth, height: winHeight },
    // 只是给人看的期望值：页面里的 outerWidth/Height 现在是**真实值**（等于 --window-size）。
    // 保留字段是为了不破坏已有调用方 / 审计报告的字段名。
    outer: { width: Math.min(sw, winWidth), height: Math.min(sh, winHeight + outerJitter) },
    // 不再伪造窗口坐标：windowPos 曾经注入成 0,0，一次 mousemove 的 (screenX-clientX) 就把它打穿。
    // 真实值来自 browser.js 的 --window-position，与事件坐标天然自洽。
    windowPos: null,
    hardwareConcurrency: config.fingerprint?.varyHardware ? pick(rand, [4, 6, 8, 12, 16]) : machine.cores,
    deviceMemory: config.fingerprint?.varyHardware ? pick(rand, [4, 8, 16]) : machine.mem,
    // null = 跟随真实设备（本机触摸屏原生 maxTouchPoints=10）。
    // 注 0 是错的：任何 (any-pointer: coarse) / (pointer: coarse) 查询都能拆穿。
    maxTouchPoints: null,
    doNotTrack: null,
    pdfViewerEnabled: true,
    webgl: { vendor: gpuVendor, renderer: gpuRenderer, spoof: spoofWebgl, ...gpu },
    connection: {
      effectiveType: pick(rand, ['4g', '4g', '3g']),
      rtt: pick(rand, [50, 100, 150, 200]),
      downlink: pick(rand, [10, 9.4, 8.7, 6.2, 12.3])
    },
    voices: buildVoices(rand, plat.key, locale),
    devices: buildDevices(rand, plat.key),
    battery: {
      charging: rand() > 0.25,
      chargingTime: 0,
      dischargingTime: Infinity,
      level: Number((0.55 + rand() * 0.44).toFixed(2))
    },
    notificationPermission: 'default',
    canvasSeed: randInt(rand, 1, 2 ** 31 - 1),
    audioSeed: randInt(rand, 1, 2 ** 31 - 1),
    textSeed: randInt(rand, 1, 2 ** 31 - 1),
    deviceScaleFactor: 1
  };
}

/** 供 /api 与 selftest 展示的摘要 */
export function fingerprintSummary(fp) {
  return {
    ua: fp.ua,
    platform: fp.platform,
    locale: fp.locale,
    timezone: fp.timezone,
    timezoneSource: fp.timezoneSource || '',
    proxyCountry: fp.proxyCountry || '',
    geoConsistency: fp.geoConsistency || { ok: true, level: 'ok', reasons: [] },
    screen: `${fp.screen.width}x${fp.screen.height}`,
    viewport: `${fp.viewport.width}x${fp.viewport.height}`,
    cores: fp.hardwareConcurrency,
    memory: `${fp.deviceMemory}GB`,
    gpu: fp.webgl.spoof ? fp.webgl.renderer : '跟随真实硬件（未改写）',
    canvasSeed: fp.canvasSeed,
    seed: fp.seed
  };
}
