import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  // 首个超管自举（2026-12-14）：库中没有任何系统账号时，用这组凭据建第一个 super。
  // 只在「空库首启」生效一次——已有账号后改这里不会再改密码（改密走面板/接口）。
  // 密码明文放 config/settings.json（该文件在 .gitignore 里，不进仓库）；
  // 留空 = 随机生成 24 位密码并只在启动日志打印一次。
  auth: {
    adminEmail: 'admin@foogle.local',
    adminPassword: ''
  },
  browserMode: 'sidecar', // sidecar | edge | chrome | chromium | attach | roxy | ads
  // AdsPower 指纹浏览器管理工具：mode=ads 时浏览器进程的创建/指纹/代理全交给它，
  // 我们只 start + connectOverCDP。浏览器跑在 baseUrl 那台主机上（可 LAN 远程）。
  adspower: {
    baseUrl: '', // 例: http://192.168.1.120:50325
    apiKey: ''
  },
  // Roxy 指纹浏览器：与 adspower 二选一。两边都配时优先 Roxy（它原生支持 LAN 自动化）。
  roxy: {
    baseUrl: '', // 例: http://192.168.1.120:50000
    apiKey: ''
  },
  attachEndpoint: 'http://127.0.0.1:9222',
  // CDP 直连兼容层（见 src/cdp/）。enabled 默认 false 走原来的驱动层，验证通过后再改默认；
  //   true 时 sidecar/edge 分支改用 CdpBrowser.connect()，
  //   唯一目的是不发 Runtime.enable / Runtime.addBinding（可探测痕迹）。
  cdp: { enabled: false, timeoutMs: 45000 },
  headless: false,
  maxConcurrentInstances: 3,
  launchStaggerMs: 1500,
  locale: 'zh-CN',
  timezoneFallback: 'Asia/Shanghai',
  keepBrowserOpenOnError: true,
  stateSaveAfterTask: true,
  traceOnError: false,
  slowMo: 0,
  profilesDir: 'profiles',
  dataDir: 'data',
  artifactsDir: 'data/artifacts',
  statesDir: 'data/states',
  proxyCheckUrl: 'http://api.ipify.org/?format=json',
  proxyCheckTimeoutMs: 12000,
  // 代理策略（见 src/proxy-plan.js）。默认「不拦、只提示」：
  //   配了代理就用代理，没配就走本机直连并打一行明确警告 —— 代理策略不该成为
  //   起实例/点按钮/填表单这条主路径的门槛。
  proxy: {
    maxAccountsPerProxy: 3, // 一个代理最多绑几个号（占满阈值，可在设置里调）
    upstream: '', // 一级代理出口（可选）：本机在国内时用它做链式中转，例 socks5://host:port
    requireForLogin: false, // false = 无代理账号不拒绝启动（原默认 true 会把 login 直接拦死）
    authInSidecar: 'switch-chrome', // 'switch-chrome' | 'error' | 'direct'（带认证代理在 sidecar 下会被 Chrome 静默丢弃，切 chrome 才真走代理）
    requireCheckFresh: false, // 预留：是否要求 proxyInfo 在 N 小时内体检过（先只读不实现）
    rebuildOnDirectForLogin: false // true = 复用直连实例撞上必检动作时关窗重建（会闪窗/丢页面，默认关）
  },
  // 指纹注入总闸（browser.js 的 useStealth）。true = 注入 stealth.js 脚本（原有行为）；
  // false = 纯原生浏览器，不注入任何指纹补丁（审计基线 / 需要原样对照时用）。
  // 缺省即 true：browser.js 与 renderer 都按 `enabled !== false` 判定，
  // 所以「键不在」和「enabled:true」等价 —— 这里显式写出来，GET /api/config 才不会回 null，
  // 界面的「指纹注入」勾选态/概览文案才有确定来源。
  stealth: { enabled: true },
  login: {
    retry: 1,
    stepTimeoutMs: 45000,
    // 人工挑战（captcha / needs_verification）窗口保留时长：默认 5 分钟。
    // login.js 在 captcha / needs_verification 时不清窗口，最多等这么久，用户手动过验证码后程序继续轮询结果。
    // 0 = 不等待（原行为，判到 captcha 立刻收口）；要关掉就显式设 0。
    // 注意：config/settings.json 里若写了 login.challengeWaitMs，会覆盖这里的默认值（deepMerge）。
    challengeWaitMs: 300000,
    // watchlogin（只监听人工登录，不导航）的轮询间隔：每这么久读一次 cookie 指纹。
    // 太密会白烧 CPU，太疏用户过了验证码半天没反应；3s 是「几乎立刻」与「几乎不耗」之间的折中。
    // 监听总时长由 job.params.timeoutMs 决定（默认 600000 = 10 分钟）。
    watchPollMs: 3000,
    otpWaitSeconds: 45,
    // 二维码挑战 → 短信验证 自动降级（qr-sms-helper-edge 的等价实现）
    // 默认关闭：降级期间会把浏览器 UA 临时改成 iPad + 清 client hints，
    // 属于「有副作用的能力」，只在明确撞到二维码时按需打开。
    qrDowngrade: {
      enabled: false,
      // L0 = HTTP 侧通道（context.request，无 JS 指纹面）；L1 = 浏览器内 CDP + 页面 XHR
      transport: 'auto', // auto | http | browser
      // 降级成功后用什么身份打开短信页：auto = 先桌面，被弹回扫码再转移动端
      smsOpenUa: 'auto', // auto | desktop | mobile
      // 移动端环境还原时机：verifyEnd = 交回调用方，验证流程结束再还原
      holdEnvUntil: 'verifyEnd', // verifyEnd | navigate
      reloadBeforeDecode: true,
      ua: null, // null = 内置 iPad Mini UA
      rpc: { init: 'MypxBd', modac: 'YDtwf', okMark: '[3,null,4]' }
    },
    signInUrl:
      'https://accounts.google.com/signin/v2/identifier?hl=zh-CN&flowName=GlifWebSignIn&flowEntry=ServiceLogin&continue=https%3A%2F%2Fmyaccount.google.com%2F'
  },
  family: {
    inviteUrl: 'https://families.google.com/family/invite',
    detailsUrl: 'https://myaccount.google.com/family/details',
    invitees: [],
    perAccountInviteLimit: 5,
    // 母号链路是否自动邀请自己名下的子号（关掉则回落到 invitees 手写列表）
    autoInviteChildren: true,
    // 子号链路是否自动接受家庭邀请
    autoAcceptOnChildChain: true,
    // 子号接受邀请的等待上限
    acceptTimeoutMs: 30000
  },
  payments: {
    settingsUrl: 'https://pay.google.com/gp/w/u/0/home/settings',
    closeReasonIndex: 0
  },
  warmup: { enabled: true, visits: ['https://www.google.com/', 'https://www.youtube.com/'] },
  // 接码平台（短信验证码那一环）。apiKey 放 config/settings.json 或环境变量 SMSBOWER_API_KEY
  sms: {
    enabled: false,
    provider: 'smsbower',
    apiKey: '',
    baseUrl: 'https://smsbower.page/stubs/handler_api.php',
    service: 'go', // Google
    country: 0, // 0 = 俄罗斯；按需改
    maxPrice: null,
    minPrice: null,
    providerIds: '',
    exceptProviderIds: '',
    httpTimeoutMs: 20000,
    codeTimeoutMs: 90000, // 单号码等码上限：90s 不到就弃号换租（超时还占着等平台短信是浪费——英国号 0.06$ 重租更划算）
    pollIntervalMs: 5000,
    maxNumbers: 2, // 一个号失败就换号重试几次
    autoCancelOnFail: true, // 失败路径都尝试退款
    cancelMinAgeMs: 120000, // 平台规则：取号后 2 分钟内取消会被拒且不退款
    fillNumberAttempts: 2
  },
  // 短信代发（laoshiren，2026-12-15）：QR 挑战页出图后把 g.co/verify 短链交给
  // 美区实体卡代发短信，替代人工扫码。enabled+apiKey 齐备且 autoSend 才接管；
  // API 终局失败 = 任务判负，不回落人工。文档 docs/sms-api.zh-CN.md 同款契约。
  smsSend: {
    enabled: false,
    apiKey: '',
    baseUrl: 'https://redeem.laoshirenvip.com/api/sms/v1',
    autoSend: true, // QR 出图即自动提交；false = 仍走人工扫码台
    pollMs: 3000,   // 任务状态轮询间隔
    submitTimeoutMs: 120000 // 建任务/重发的 HTTP 超时（文档建议 120s）
  },
  // 账号推送目标（2026-12-14）：把凭证经 API 推到外部号池，src/push.js 按 type 分派契约。
  // 第一目标 matrixrouter；format=凭证格式（antigravity=refresh_token 授权体）。
  push: {
    targets: {
      matrixrouter: {
        name: 'MatrixRouter',
        type: 'matrixrouter',
        baseUrl: 'https://matrixrouter.ai/sd2',
        token: '', // x-admin-token，存本机 config/settings.json，不进日志
        group: 'shared', // auto_provision 分组（shared/private，2026-12-14 用户裁决默认 shared）
        format: 'antigravity',
        enabled: true
      }
    }
  },
  fingerprint: {
    uaOverrideMajor: null,
    forceTimezone: null,
    forceLocale: null,
    // 时区与 locale 主时区的偏移容差（小时）：超过就进 geoConsistency.reasons，审计报 warn
    tzOffsetToleranceHours: 2,
    // 额外的离群时区黑名单（IANA 名）；默认已内置 Asia/Urumqi、Asia/Kashgar 一类大陆离群值
    timezoneOutliers: [],
    // 一致性优先的三个开关：默认全部关闭，避免主世界与 Worker 说法不一致
    webglSpoof: false,
    allowCrossPlatform: false,
    varyHardware: false
  }
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (isObj(v) && isObj(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

const SETTINGS_PATH = abs('config/settings.json');

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

/** 内存中的生效配置；改配置后调用 reloadConfig() 或 saveConfig() */
export let config = deepMerge(DEFAULTS, readSettings());

export function reloadConfig() {
  config = deepMerge(DEFAULTS, readSettings());
  return config;
}

/** 结构深比较：对象键序无关，数组按下标顺序，标量走 ===（配置里的值都是 JSON 可表达类型） */
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * 剪掉「与 DEFAULTS 同位置深相等」的叶子键 —— settings.json 只留用户真改过的值。
 *
 *   - 数组按深比较（[] 与 DEFAULTS 的 [] 视为相同；顺序敏感的数组按顺序比）
 *   - DEFAULTS 里不存在的键一律保留（用户自定义键不能丢）
 *   - 子对象剪空后整枝剔除，不留 {"login": {}} 这种空壳（等同「没写过」，语义一致）
 *   - 纯函数：不改入参，也不改 DEFAULTS
 */
export function pruneDefaults(node, def = DEFAULTS) {
  if (!isObj(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    const hasDef = isObj(def) && Object.prototype.hasOwnProperty.call(def, k);
    const dv = hasDef ? def[k] : undefined;
    if (!hasDef) {
      out[k] = v; // 自定义键：保留整枝
      continue;
    }
    if (isObj(v) && isObj(dv)) {
      const sub = pruneDefaults(v, dv);
      if (Object.keys(sub).length) out[k] = sub; // 剪空 → 整枝剔除
      continue;
    }
    if (deepEqual(v, dv)) continue; // 与默认值相同 → 剔除
    out[k] = v;
  }
  return out;
}

/**
 * 写配置：**落盘态是剪枝版，内存态是完整版，两者故意不同。**
 *
 * 落盘只写「与 DEFAULTS 不同」的键，这样以后改 src/config.js 的默认值能立刻生效
 * （否则每次保存都把当时的默认值钉成快照，改 DEFAULTS 静默失效）。
 * 但内存里的 config 必须是 deepMerge 后的完整对象：运行时要直接读
 * config.login.challengeWaitMs 这类叶子，剪枝版会让上层代码拿到 undefined；
 * 而且把剪枝版留在内存里，下一次 saveConfig 的 deepMerge 基底就缺键，
 * 默认值虽能补回来，但补回来的是「当时」的默认值，会和已落盘状态错位。
 * 所以顺序固定：先 merged → 落盘 pruned → 最后把完整 merged 赋给 config。
 */
export function saveConfig(patch) {
  const merged = deepMerge(config, patch);
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(pruneDefaults(merged), null, 2)}\n`, 'utf8');
  config = merged;
  return config;
}

export function ensureRuntimeDirs() {
  for (const key of ['profilesDir', 'dataDir', 'artifactsDir', 'statesDir']) {
    fs.mkdirSync(abs(config[key]), { recursive: true });
  }
}

/* ==========================================================================
 * 配置落盘策略（不要退回「全量快照」写法）
 * --------------------------------------------------------------------------
 * 运行时配置 = deepMerge(DEFAULTS, readSettings())，所以 settings.json 只应该
 * 存「用户显式改过的值」，空文件（{}）表示全部走 DEFAULTS。
 * 两个写入点都遵守这条：bootstrapSettings() 首启落 {}，saveConfig() 落剪枝版
 * （pruneDefaults，见上方 saveConfig 注释）。
 *
 * 为什么首次启动只落 {} 而不是 DEFAULTS 的全量展开：
 *   一旦把 DEFAULTS 整个写进 config/settings.json，每个键就变成一份硬编码
 *   快照，此后修改 src/config.js 里的 DEFAULTS 会被这份快照静默覆盖 ——
 *   改默认值等于没改，而且不报任何错。真实事故：login.challengeWaitMs 的
 *   默认值从 0 改成 300000 后，运行时仍是 0，因为 settings.json 里钉着 0。
 *
 * 想知道「有哪些配置键、默认值是多少」：看 refreshSettingsExample() 生成的
 *   config/settings.example.json —— 它是当前 DEFAULTS 的完整展开，供阅读和
 *   复制片段，运行时不会被读取（readSettings 只读 settings.json）。
 * ======================================================================== */

const EXAMPLE_PATH = abs('config/settings.example.json');

/**
 * 把当前 DEFAULTS 的完整展开写进 config/settings.example.json（纯参考模板）。
 * 内容没变化就不落盘，避免每次启动都改文件时间戳。
 */
export function refreshSettingsExample() {
  const body = `${JSON.stringify(DEFAULTS, null, 2)}\n`;
  try {
    if (fs.readFileSync(EXAMPLE_PATH, 'utf8') === body) return EXAMPLE_PATH;
  } catch {
    /* 不存在 → 下面写一份 */
  }
  fs.mkdirSync(path.dirname(EXAMPLE_PATH), { recursive: true });
  fs.writeFileSync(EXAMPLE_PATH, body, 'utf8');
  return EXAMPLE_PATH;
}

/**
 * 首次启动时落地一份可编辑的 settings.json：只写 {}，把 DEFAULTS 留作唯一
 * 真值来源（理由见上方策略注释）。同时刷新示例模板。
 */
export function bootstrapSettings() {
  if (!fs.existsSync(SETTINGS_PATH)) {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, '{}\n', 'utf8');
  }
  try {
    refreshSettingsExample();
  } catch {
    /* 示例模板写不出来不该挡住启动 */
  }
}
