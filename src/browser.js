import fs from 'node:fs';
import path from 'node:path';
import { config, abs } from './config.js';
import { loadPlaywright } from './pw.js';
import { fingerprintFor } from './fingerprint.js';
import { buildInitScript } from './stealth.js';
import { startSidecar, stopSidecar, webrtcArgs, edgeExe } from './sidecar.js';
import { parseProxy, maskProxy } from './proxy.js';
import { planProxy } from './proxy-plan.js';
import { profileDirFor, patchAccount, upsertPoolContainer } from './store.js';

// 指纹浏览器 provider 运行时挑选：显式 roxy 或已配 config.roxy 时走 roxy，否则 adspower。
// 两个模块导出同名同语义接口（ads* 命名是历史遗留，勿按字面理解）。
const isRemoteFpKind = (k) => k === 'roxy' || k === 'ads';
export async function fbProvider(requestedMode = '') {
  const useRoxy = requestedMode === 'roxy' || Boolean(config.roxy?.baseUrl && config.roxy?.apiKey);
  const mod = await import(useRoxy ? './roxy.js' : './adspower.js');
  return { mod, name: useRoxy ? 'roxy' : 'adspower', kind: useRoxy ? 'roxy' : 'ads' };
}
import { ensureDir, safeName, sleep } from './util/fsx.js';
import { logger } from './util/log.js';

export const liveSessions = new Map();
let launchCounter = 0;

/**
 * 关闭前的静置时间：给渲染进程/存储层把内存里的 cookie 刷进 profile 的机会。
 * 0 会让「刚 addCookies 就关」这种场景偶发丢项。
 */
const CLOSE_SETTLE_MS = 500;
/** 等 sidecar 子进程自己退出的上限，超时才 SIGKILL。8s 足够 Chrome 写库并退出。 */
const SIDECAR_STOP_TIMEOUT_MS = 8000;

const CAMO_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  // chrome / chromium / edge 三个模式共用这份参数：禁扩展，且不会出现「是否添加扩展」的提示条。
  // 指纹一致性：navigator.plugins 已由 stealth.js（buildInitScript）伪造，真实扩展列表不参与该指纹，
  // 因此禁扩展不会产生「plugins 说有、扩展数为 0」的矛盾。
  // 第二个只管后台组件扩展，不动默认应用列表 —— 刻意**不加** --disable-default-apps（会改 app 列表，可能造成指纹差异）。
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  // Edge 私有开关（购物助手）。Chrome 不认识它，按未知开关忽略，无害；两个模式共用同一份参数。
  '--no-edge-shopping-assistant',
  '--disable-blink-features=AutomationControlled',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-breakpad',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--metrics-recording-only',
  '--no-service-autorun'
];

async function applyClientHints(context, page, fp, kind = '') {
  // 远端指纹浏览器（roxy / ads）的 UA、指纹与随代理 IP 自动时区全归其内核托管，严禁二次 CDP 注入打架
  if (isRemoteFpKind(kind)) return { ok: true, actual: '', skipped: true };
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: fp.ua,
      acceptLanguage: fp.acceptLanguage,
      platform: fp.platformHeader,
      userAgentMetadata: {
        brands: fp.brands.map((b) => ({ brand: b.brand, version: b.version })),
        fullVersion: fp.fullVersion,
        fullVersionList: fp.brands.map((b) => ({
          brand: b.brand,
          // 与 stealth.js 同一处 bug 同一个修法：GREASE 项（99.0.0.0）不能按品牌名判，
          // 一律取 brands 里带的 fullVersion。否则 HTTP 头 sec-ch-ua-full-version-list 会把
          // GREASE 也填成引擎完整版本，与 JS 侧 fullVersionList 对不上 —— 那是新的自证矛盾。
          version: b.fullVersion || b.version
        })),
        platform: fp.platformHeader,
        platformVersion: fp.osVersion,
        architecture: fp.architecture,
        model: '',
        mobile: false,
        bitness: fp.bitness,
        wow64: false
      }
    });
  } catch (e) {
    logger.dim(`client hints 注入跳过: ${e.message}`);
  }

  // 时区 / 语言走 CDP —— 这条路对 sidecar(connectOverCDP) / chrome / chromium 都成立
  return alignTimezone(context, page, fp, kind);
}

/**
 * 时区对齐：唯一真相来源是 Emulation.setTimezoneOverride。
 *
 * 三种模式为什么都必须落在这里：
 *   chrome / chromium —— launchPersistentContext 的 timezoneId 只覆盖它自己创建的新页面；
 *                        换代理后重新 openProfile 时，老 profile 里的页面不会自己跟新画像，必须追改。
 *   sidecar / attach  —— context 来自 connectOverCDP，没有 timezoneId 入口，只有 page 级 CDP 能改。
 *
 * 发完命令必须回读一次再断言「已对齐」，否则「发了但没生效」是静默失败。
 */
async function alignTimezone(context, page, fp, kind = '') {
  if (isRemoteFpKind(kind)) return { ok: true, actual: '', skipped: true };
  if (!fp?.timezone) return { ok: false, actual: '', error: 'no-timezone' };

  let cdp = null;
  let err = '';
  try {
    cdp = await context.newCDPSession(page);
  } catch (e) {
    err = e.message;
    try {
      cdp = await page.context().newCDPSession(page);
    } catch (e2) {
      err = `${err} / ${e2.message}`;
    }
  }
  if (!cdp) {
    logger.warn(
      `[tz] 拿不到 page 级 CDP session（kind=${kind || '?'}），时区 ${fp.timezone} 未生效: ${String(err).slice(0, 160)}`
    );
    return { ok: false, actual: '', error: err };
  }

  try {
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone });
  } catch (e) {
    logger.warn(`[tz] setTimezoneOverride 被拒（tz=${fp.timezone}）: ${String(e.message).slice(0, 140)}`);
    return { ok: false, actual: '', error: e.message };
  }
  if (fp.locale) await cdp.send('Emulation.setLocaleOverride', { locale: fp.locale }).catch(() => {});

  let actual = '';
  try {
    actual = String(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
  } catch {
    /* about:blank 竞态或页面已崩：无回读，按已下发处理 */
  }
  const aligned = !actual || actual === fp.timezone;
  logger.info(
    `时区已对齐: tz=${fp.timezone} 来源=${fp.timezoneSource || 'unknown'}${actual ? ` 实测=${actual}` : ' 实测=未回读'} kind=${kind || 'unknown'}`
  );
  if (!aligned) logger.warn(`[tz] 回读不一致: 期望 ${fp.timezone} 实际 ${actual}（kind=${kind || '?'}）`);
  return { ok: aligned, actual };
}

function buildArgs(fp, account) {
  const idx = launchCounter++ % 6;
  const w = fp.viewport.width;
  const h = fp.viewport.height;
  return [
    `--lang=${fp.locale}`,
    ...CAMO_ARGS,
    `--window-size=${w},${h}`,
    `--window-position=${40 + idx * 48},${24 + idx * 36}`,
    '--homepage=about:blank'
  ];
}

/* AdsPower 调试端口槽位：39101–39150，并发会话各占一个，关闭即归还。
   固定端口 + Windows 侧静态 portproxy 转发是跨机 CDP 的唯一通道
   （Chrome 只绑 127.0.0.1，随机端口没法配静态转发）。槽位数 >> 并发上限，正常用不完。 */
const ADS_PORT_BASE = 39101;
const ADS_PORT_SLOTS = 50;
function allocAdsDebugPort() {
  const used = new Set();
  for (const s of liveSessions.values()) {
    if (s?.adsRuntime?.debugPort) used.add(s.adsRuntime.debugPort);
  }
  for (let i = 0; i < ADS_PORT_SLOTS; i++) {
    const p = ADS_PORT_BASE + i;
    if (!used.has(p)) return p;
  }
  throw new Error(`AdsPower 调试端口槽位已占满（${ADS_PORT_SLOTS} 个），请先关掉一些实例`);
}

/**
 * 打开一个账号的独立实例（独立 user-data-dir + 指纹 + 代理）。
 * @returns {Promise<{context,page,fp,kind,close,account}>}
 */
/** ads/roxy 环境直接用账号原始代理地址：指纹浏览器主机直连二级代理出口。
 *  链式中继（本机 relay → 一级 → 二级）只给 Node 侧协议调用用
 *  （antigravity.js chainTunnel / 代理体检），不进浏览器环境配置。 */

/**
 * 子号容器环境**前置创建**（ads/roxy 模式）：导入子号时为母号建好
 * childrenProfileId 环境——代理内嵌与 openProfile 懒建路径完全同构，
 * 子号进来直接有窝，不用等首次登录才现建。非 ads 模式无远端环境可建。
 * @returns {{ok:boolean, profileId?:string, created?:boolean, skipped?:boolean, detail?:string}}
 */
export async function ensureChildrenEnv(master) {
  const mode = String(config.browserMode || 'sidecar').toLowerCase();
  if (mode !== 'roxy' && mode !== 'ads') return { ok: true, skipped: true, detail: `模式=${mode} 无远端环境，本地目录启动时自建` };
  const existing = String(master?.childrenProfileId || '').trim();
  if (existing) return { ok: true, profileId: existing, created: false };
  const { mod: fb } = await fbProvider(mode);
  if (!fb.adsConfigured()) return { ok: false, detail: '指纹浏览器未配置（Roxy/AdsPower API）' };
  const created = await fb.adsCreateProfile({
    name: `${master.email} [children]`,
    proxy: master.proxy || '',
    remark: 'sidecar-children-container'
  });
  await patchAccount(master.id, { childrenProfileId: created.profile_id }).catch(() => {});
  logger.info(`[${master.email}] 子号容器环境已创建: ${created.profile_id}`);
  return { ok: true, profileId: created.profile_id, created: true };
}

// childenv opens the container *as its owner*. Object identity does not distinguish it from the master's personal window.
export function profileTarget(account, opts = {}) {
  const profileOwner = opts.profileOwner || account;
  const profileField = opts.profileField || 'adsProfileId';
  const sessionKey = opts.sessionKey || account.id;
  /* 池容器（2026-12-07 池化）：sessionKey=pool:<poolId> 时 profileOwner 是池伪账号
     （poolPseudoAccount，自带 dirId/proxy/fpSeed），容器语义与母号容器一致——
     代理评估继承 owner、不触发母号禁扩展规则、命名走容器分支。 */
  const isPool = String(sessionKey).startsWith('pool:');
  const isContainer = profileField === 'childrenProfileId' || isPool;
  if (profileField === 'childrenProfileId' && (!opts.profileOwner || sessionKey !== `container:${profileOwner.id}`)) throw new Error('子号容器的会话键与母号不匹配');
  if (isPool && (!opts.profileOwner || !profileOwner.poolContainer)) throw new Error('池容器的会话键与池伪账号不匹配');
  return { profileOwner, profileField, sessionKey, isContainer, isPool };
}

/**
 * 判定远端指纹浏览器（Roxy/Ads）本次开窗是否附加 --disable-extensions：
 * - forceEnableExtensions=true（如 shellunlock）一律启用扩展
 * - 子号容器（isContainer=true，即使由母号 childenv / containerscan 拉起）不触发母号禁扩展规则
 * - 仅母号个人窗（!isContainer && account.role==='master'）或显式 disableExtensions=true 时禁用
 */
export function shouldDisableExtensions(account, opts = {}, isContainer = false) {
  if (opts?.forceEnableExtensions) return false;
  return Boolean(opts?.disableExtensions || (!isContainer && account?.role === 'master'));
}

export async function openProfile(account, opts = {}) {
  const { chromium } = await loadPlaywright();
  const { profileOwner, profileField, sessionKey, isContainer, isPool } = profileTarget(account, opts);
  const fp = fingerprintFor(profileOwner);
  const headless = opts.headless ?? config.headless;
  let mode = String(opts.browserMode || config.browserMode || 'sidecar').toLowerCase();
  if (mode === 'ads' && Boolean(config.roxy?.baseUrl && config.roxy?.apiKey)) mode = 'roxy';
  const requestedMode = mode;
  const dir = isContainer ? `${profileDirFor(profileOwner)}-children` : profileDirFor(account);
  ensureDir(dir);

  const parsed = profileOwner.proxy ? parseProxy(profileOwner.proxy) : null;
  // 代理决策按 owner 的代理评估（容器里子号自己没有 proxy 时不能误判成直连）
  const planAccount = isContainer ? { ...account, proxy: profileOwner.proxy || '' } : account;

  /* 代理决策：唯一入口是纯函数 planProxy（src/proxy-plan.js）。
   * 旧写法是在下面 sidecar 分支里内联判断「代理串带认证就把 proxyServer 置成空」，
   * 带账号密码的代理串会被静默降级成直连，只有一行 warn，任务照跑 —— 多个号在 Google 侧
   * 就是同一个本机出口 IP。现在：要么带上代理跑，要么换模式带上代理，要么直接启动失败。 */
  const plan = planProxy(planAccount, mode, {
    requireProxy: opts.requireProxy ?? config.proxy?.requireForLogin,
    authInSidecar: config.proxy?.authInSidecar
  });
  if (plan.action === 'requires-proxy') {
    // 抛给 runner：记成 error + statusDetail，不要静默继续跑
    throw new Error(plan.reason);
  }
  if (plan.action === 'switch-chrome') {
    // 真把 mode 改成 chrome / edge：下面的分支判断、launchPersistent() 里的 channel
    // 都读这个变量，所以这是一次真实的路径切换，不是只改日志。
    // edge 模式撞上带认证代理时切成 edge（channel:'msedge' + Playwright proxy），
    // 不是切 chrome —— 画像已经写死了 Edg/，真身换 Chrome 就是自证矛盾。
    mode = requestedMode === 'edge' ? 'edge' : 'chrome';
    logger.warn(
      `[${account.email}] 已自动切换到 ${mode} 模式以保留代理认证（${maskProxy(parsed)}）：sidecar 的 --proxy-server 无法携带账号密码`
    );
  }
  if (plan.action === 'direct' && parsed) {
    // 账号本来配了代理却走到直连：这是「降级」，必须显眼。
    logger.warn(
      `[${account.email}] 代理未生效，本次走本机直连（原因：${plan.reason}）—— 多账号同时直连会在目标站点侧共享同一出口 IP`
    );
    logger.dim(
      `[${account.email}] 被丢弃的代理：${maskProxy(parsed)}；想保住代理把 config.proxy.authInSidecar 设成 'switch-chrome'（默认）或 'error'（直接拒绝启动）`
    );
  } else if (plan.action === 'direct') {
    // 账号本来就没配代理：正常主路径，一行 info 留痕，不吵
    logger.info(`[${account.email}] 该账号未配置代理，走直连`);
  }

  const proxy = plan.playwrightProxy || undefined;
  const args = buildArgs(fp, account);
  // WebRTC 策略名（只用于日志核对）：与 sidecar.webrtcArgs 的取值规则一一对应。
  // attach 不接管启动参数，日志里记 off。
  const webrtcPolicy = plan.direct ? 'default_public_interface_only' : 'disable_non_proxied_udp';

  const common = {
    headless,
    proxy,
    args,
    slowMo: config.slowMo || 0,
    locale: fp.locale,
    timezoneId: fp.timezone,
    userAgent: fp.ua,
    viewport: headless ? { width: fp.viewport.width, height: fp.viewport.height } : null,
    ignoreDefaultArgs: ['--enable-automation'],
    acceptDownloads: true,
    colorScheme: 'light',
    deviceScaleFactor: 1,
    downloadsPath: ensureDir(abs('data/downloads')),
    timeout: 60000
  };

  let context = null;
  let kind = mode;
  let cdpBrowser = null;
  let sidecar = null;
  let adsRuntime = null;
  let adsNoExt = false;

  // WebRTC 收口：chrome / chromium / edge 是我们自己拉起的实例，启动参数在我们手里，每个分支都要带
  // webrtcArgs（有代理 → disable_non_proxied_udp；无代理 → default_public_interface_only）。
  // 旧开关 --webrtc-ip-handling-policy 由 SC_WEBRTC_LEGACY_POLICY / config.webrtc.legacyPolicy 显式 opt-in。
  // attach 接管的是用户自己开着的实例，参数由原实例决定，这里不能也不该插手（见下方 attach 分支）。
  const launchPersistent = async () => {
    // chrome / edge 都是「系统已装浏览器 + Playwright 托管」：代理认证只有这条路能带（proxy.username）。
    // Playwright 里 Edge 的 channel 名是 msedge（Chrome 是 chrome），其余参数完全共用。
    if (mode === 'chrome' || mode === 'edge') {
      const channel = mode === 'edge' ? 'msedge' : 'chrome';
      try {
        const ctx = await chromium.launchPersistentContext(dir, {
          ...common,
          channel,
          args: [...args, ...webrtcArgs(parsed?.server ?? null, { legacy: config.webrtc?.legacyPolicy === true })]
        });
        kind = mode;
        return ctx;
      } catch (e) {
        const first = String(e.message || '').split('\n')[0];
        if (mode === 'edge') {
          // Edge 不许像 Chrome 那样静默退回内置 chromium：UA 里已经写了 Edg/，真身却换成
          // Chromium 内置包，等于自己把矛盾摆到台面上。只允许换成「另一个真实的 msedge.exe」重试。
          const exe = edgeExe();
          if (exe && /msedge/i.test(exe)) {
            logger.warn(`Playwright channel=msedge 启动失败，改用 msedge.exe 直接启动: ${first}`);
            const ctx = await chromium.launchPersistentContext(dir, {
              ...common,
              executablePath: exe,
              args: [...args, ...webrtcArgs(parsed?.server ?? null, { legacy: config.webrtc?.legacyPolicy === true })]
            });
            kind = 'edge';
            return ctx;
          }
          throw new Error(`Edge 启动失败：${first}`);
        }
        logger.warn(`系统 Chrome 启动失败，回退内置 chromium: ${first}`);
      }
    }
    const ctx = await chromium.launchPersistentContext(dir, {
      ...common,
      args: [...args, ...webrtcArgs(parsed?.server ?? null, { legacy: config.webrtc?.legacyPolicy === true })]
    });
    kind = 'chromium';
    return ctx;
  };

  if (mode === 'roxy' || mode === 'ads') {
    /* 指纹浏览器模式（Roxy / AdsPower）：浏览器进程的创建/指纹/代理/自动时区全部交给远端主机。
       本侧职责 = 维护「账号 → adsProfileId」映射 + start + connectOverCDP。 */
    const { mod: fb, name: fbName, kind: fbKind } = await fbProvider(mode);
    if (!fb.adsConfigured()) {
      throw new Error(`浏览器模式 = ${mode} 但指纹浏览器未配置：请到「设置」填写 Roxy/AdsPower 的 API 地址和 Key`);
    }
    /* 环境直接吃账号原始代理（指纹浏览器主机自己拨出口）；
       链式中继只给 Node 侧协议调用，不进环境配置。 */
    const effectiveProxy = profileOwner.proxy || '';
    let profileId = String(profileOwner[profileField] || '').trim();
    if (!profileId && isPool) {
      throw new Error(`池容器 ${sessionKey} 缺少 dirId（注册表损坏/分配未完成）——请重新分配池`);
    }
    if (!profileId) {
      const created = await fb.adsCreateProfile({
        name: isContainer ? `${profileOwner.email} [children]` : account.email,
        proxy: effectiveProxy,
        remark: isContainer ? 'sidecar-children-container' : 'sidecar-auto'
      });
      profileId = created.profile_id;
      await patchAccount(profileOwner.id, { [profileField]: profileId }).catch(() => {});
      logger.info(`[${account.email}] ${fbName} 环境已创建: ${profileId}${isContainer ? `（子号容器，挂到 ${profileOwner.email}）` : ''}`);
    } else if (isContainer && profileOwner.childrenProfileCustom) {
      // 手动指定的已有 Roxy 容器窗口：保留用户在 Roxy 客户端内为该窗口配好的原装代理与环境，不强行覆写防跳 IP 掉登录态
      logger.dim(`[${account.email}] 手动绑定容器窗口（${profileOwner.childrenProfileName || profileId}），保留 Roxy 窗口原有代理配置`);
    } else {
      // 系统自建环境：账号侧的 proxy 是唯一真相源，环境跟着它走
      await fb.adsUpdateProxy(profileId, effectiveProxy).catch((e) => {
        logger.warn(`[${account.email}] ${fbName} 代理同步失败（继续用环境现有配置启动）: ${e.message}`);
      });
    }
    // AdsPower 需要固定端口 + portproxy 转发（Chrome 只绑回环）；Roxy 内核绑 0.0.0.0 不需要
    const debugPort = fbName === 'adspower' ? allocAdsDebugPort() : 0;
    const noExt = shouldDisableExtensions(account, opts, isContainer);
    let attached = false;
    if (await fb.adsIsActive(profileId)) {
      const ep = typeof fb.adsActiveEndpoint === 'function' ? await fb.adsActiveEndpoint(profileId).catch(() => '') : '';
      if (ep) {
        try {
          await fb.adsWaitCdp(ep, { timeoutMs: 8000 });
          cdpBrowser = await chromium.connectOverCDP(ep);
          context = cdpBrowser.contexts()[0];
          if (!context) throw new Error('CDP 上没有可用的 context');
          kind = fbKind;
          adsRuntime = { profileId, endpoint: ep, debugPort };
          adsNoExt = noExt;
          attached = true;
          logger.info(`[${account.email}] 接管在跑的 ${fbName} 环境 (${ep})，窗口保持原样`);
        } catch (e) {
          logger.warn(`[${account.email}] 接管在跑环境失败，退回停+启: ${String(e?.message || e).slice(0, 140)}`);
          cdpBrowser = null;
          context = null;
        }
      }
      if (!attached) {
        logger.dim(`[${account.email}] 环境已在运行，先停止再重启`);
        await fb.adsStopBrowser(profileId);
        await sleep(2500);
      }
    }
    if (!attached) {
      /* 环境被外部删除（用户在 Roxy 客户端手删窗口）时按同配置重建重试一次
         （2026-12-14 gras94714 用户裁决）——/browser/open 报「窗口/数据不存在」
         不再硬失败。dirId 回写：账号走 patchAccount，池容器走 upsertPoolContainer。 */
      for (let attempt = 0; ; attempt++) {
        try {
          logger.info(`[${account.email}] 启动 ${fbName} 环境: ${profileId}${effectiveProxy ? '（代理内嵌）' : '（直连）'}${debugPort ? ` 端口槽=${debugPort}` : ''}`);
          if (noExt) logger.dim(`[${account.email}] 本次启动禁用全部扩展（${!isContainer && account.role === 'master' ? '母号全程' : '登录期间'}）`);
          const started = await fb.adsStartBrowser(profileId, {
            headless,
            debugPort,
            extraArgs: noExt ? ['--disable-extensions'] : []
          });
          adsNoExt = noExt;
          await fb.adsWaitCdp(started.cdpEndpoint);
          cdpBrowser = await chromium.connectOverCDP(started.cdpEndpoint);
          context = cdpBrowser.contexts()[0];
          if (!context) throw new Error(`${fbName} CDP ${started.cdpEndpoint} 上没有可用的 context`);
          kind = fbKind;
          adsRuntime = { profileId, endpoint: started.cdpEndpoint, debugPort };
          logger.info(`[${account.email}] 已接管 ${fbName} 浏览器 (${started.cdpEndpoint})`);
          break;
        } catch (e) {
          const gone = /不存在|no such|not exist|not found|does not exist|deleted/i.test(String(e?.message || e));
          if (!gone || attempt >= 1) throw e;
          logger.warn(`[${account.email}] ${fbName} 环境 ${profileId} 已被外部删除，按同配置重建后重试`);
          const created = await fb.adsCreateProfile({
            name: isContainer ? `${profileOwner.email} [children]` : account.email,
            proxy: effectiveProxy,
            remark: isContainer ? 'sidecar-children-container' : 'sidecar-auto'
          });
          const oldId = profileId;
          profileId = created.profile_id;
          if (profileOwner.poolContainer && sessionKey.startsWith('pool:')) {
            await upsertPoolContainer(sessionKey.slice(5), { dirId: profileId }).catch(() => {});
          } else {
            await patchAccount(profileOwner.id, { [profileField]: profileId }).catch(() => {});
          }
          logger.info(`[${account.email}] 已重建 ${fbName} 环境: ${oldId} → ${profileId}`);
        }
      }
    }
  } else if (mode === 'sidecar' || mode === 'edge') {
    // 真实 Chrome / Edge 进程 + CDP 接管：本工具的主模式。
    // edge 与 sidecar 走同一条路径，唯一差别是 startSidecar 里选哪个 exe（msedge.exe vs chrome.exe），
    // 代理、WebRTC、时区、禁扩展这些全复用现有分支，不为 edge 另开一套。
    // proxyServer 只取 plan 的结论：带认证的串在这里要么已经被切成 chrome/edge（mode 已改，
    // 根本进不到这个分支），要么按 authInSidecar 抛错/显式降级并打过 warn，
    // 不会再出现「有代理却静默直连」。
    sidecar = await startSidecar(account, fp, {
      proxyServer: plan.proxyServer,
      index: launchCounter++,
      headless,
      browser: mode === 'edge' ? 'edge' : 'chrome'
    });
    // CDP 直连兼容层（src/cdp/，开关 config.cdp.enabled，默认关）。
    // 形状完全一样：context 仍然有 addInitScript / on('page') / newCDPSession / pages()，
    // 所以下面 300 行之后的逻辑一行都不用改。差别只在底下不发
    // Runtime.enable / Runtime.addBinding（那两条是最主流的自动化判据）。
    if (config.cdp?.enabled) {
      const { CdpBrowser } = await import('./cdp/index.js');
      context = await CdpBrowser.connect(sidecar.endpoint, {
        timeoutMs: config.cdp?.timeoutMs || 45000
      });
      kind = `${mode}-cdp`;
      logger.dim(`[${account.email}] 传输层 = CDP 直连（不发 Runtime.enable/addBinding）`);
    } else {
      cdpBrowser = await chromium.connectOverCDP(sidecar.endpoint);
      context = cdpBrowser.contexts()[0];
      if (!context) context = await cdpBrowser.newContext();
      kind = mode;
    }
    logger.info(
      `[${account.email}] 已接管真实 ${sidecar.browser === 'edge' ? 'Edge' : 'Chrome'} (CDP ${sidecar.port})`
    );
  } else if (mode === 'attach') {
    // attach 接管外部实例：进程是用户/别的工具起的，WebRTC 启动参数由原实例决定，
    // 这里不注入任何 webrtc 参数，只有页面层（stealth.js）保护。
    cdpBrowser = await chromium.connectOverCDP(config.attachEndpoint);
    context = cdpBrowser.contexts()[0];
    if (!context) throw new Error(`CDP 端点 ${config.attachEndpoint} 上没有可用的 context`);
    kind = 'attach';
    logger.info(`[${account.email}] 已接入既有浏览器 ${config.attachEndpoint}（该模式共享原实例指纹）`);
  } else {
    try {
      context = await launchPersistent();
    } catch (e) {
      const msg = String(e.message || '');
      if (/lock|in use|already running|process did exit|profiles? directory/i.test(msg)) {
        logger.warn(`[${account.email}] profile 目录疑似被占用，清理锁文件后重试`);
        for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile', 'DevToolsActivePort']) {
          try {
            fs.rmSync(path.join(dir, f), { force: true, recursive: true });
          } catch {
            /* ignore */
          }
        }
        await new Promise((r) => setTimeout(r, 800));
        try {
          context = await launchPersistent();
        } catch (e2) {
          throw new Error(
            `实例启动失败：${path.basename(dir)} 的 profile 目录被另一个 Chrome 占用。` +
              `请先关闭占用它的窗口（或换一个号/换目录）后重试。底层错误: ${String(e2.message).split('\n')[0].slice(0, 180)}`
          );
        }
      } else {
        throw e;
      }
    }
  }

  context.setDefaultTimeout(config.login?.stepTimeoutMs || 45000);
  // 本环境的真实出口代理（协议级调用要和窗口同 IP）：容器=母号代理，独立窗=自己的
  context.__exitProxy = profileOwner.proxy || '';

  // 指纹脚本：必须在任何导航之前挂好。
  // 两个关闸：opts.stealth === false（审计基线用），以及配置里的 stealth.enabled === false
  // （界面上「指纹注入」开关，关掉 = 纯原生浏览器，不做任何注入）。
  const useStealth = opts.stealth !== false && config.stealth?.enabled !== false && !isRemoteFpKind(kind);
  const initSource = useStealth ? buildInitScript(fp) : null;
  let initApplied = false;
  if (useStealth) {
    try {
      await context.addInitScript({ content: initSource });
      initApplied = true;
    } catch (e) {
      logger.dim(`context.addInitScript 不可用，改用 CDP 注入: ${e.message}`);
    }
  }
  if (!isRemoteFpKind(kind)) {
    context.on('page', (p) => {
      applyClientHints(context, p, fp, kind).catch(() => {});
      if (useStealth && !initApplied) {
        context
          .newCDPSession(p)
          .then((s) => s.send('Page.addScriptToEvaluateOnNewDocument', { source: initSource }))
          .catch(() => {});
      }
    });
  }

  // sidecar / edge / attach / roxy / ads 模式下关掉唯一标签页会带走整个浏览器，这里复用已有页
  // '-cdp' 是配置开关打开的兼容层（kind = sidecar-cdp / edge-cdp），接管语义相同
  const takeover = kind === 'sidecar' || kind === 'edge' || kind === 'attach' || isRemoteFpKind(kind) || kind.endsWith('-cdp');
  let page = null;
  if (takeover) {
    const pages = context.pages();
    page = pages[0] || (await context.newPage());
    for (const p of pages.slice(1)) {
      if (p.url() === 'about:blank') await p.close().catch(() => {});
    }
    if (useStealth && !initApplied) {
      try {
        const s = await context.newCDPSession(page);
        await s.send('Page.addScriptToEvaluateOnNewDocument', { source: initSource });
      } catch {
        /* 只能放弃注入，指纹退化 */
      }
    }
  } else {
    for (const p of context.pages()) {
      if (p.url() === 'about:blank') await p.close().catch(() => {});
    }
    page = await context.newPage();
  }
  // sidecar/edge/attach 接管的是别人已经开好的实例：除主页面外的存活页面也要追改时区（远端指纹浏览器除外）
  if (takeover && !isRemoteFpKind(kind)) {
    for (const p of context.pages().slice(0, 4)) {
      if (p === page) continue;
      await alignTimezone(context, p, fp, kind).catch(() => {});
    }
  }
  let tzApplied;
  if (isRemoteFpKind(kind)) {
    const remoteTz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone).catch(() => '');
    tzApplied = { ok: true, actual: remoteTz, managedBy: `${kind}-auto` };
  } else {
    tzApplied = await applyClientHints(context, page, fp, kind);
  }

  /**
   * 关闭实例。顺序是**实测出来的**，每一步都对应一个具体的坑，不要凭直觉改：
   *
   *   1) 先 settle 500ms：让存储层把还没落盘的 cookie 刷进 user-data-dir。
   *   2) 我们自己拉起的 sidecar（sidecar / edge 模式）→ 用 CDP `Browser.close` 让它**自己**
   *      正常退出。两个实测结论（都验证过，别想当然）：
   *        · Playwright 的 `browser.close()` 在 `connectOverCDP` 上只**断开连接**，
   *          不会关浏览器 —— 实测进程 10s+ 仍在。
   *        · 不能先 `context.close()`：它会把 CDP 会话拆掉，之后 `Browser.close`
   *          直接失败，只能退回 taskkill，等于又回到「强杀丢 cookie」。
   *      `Browser.close` 之后浏览器 400ms 左右自己退出，Cookies 库完整写盘。
   *   3) launchPersistentContext（chrome / chromium / edge 回退）没有 cdpBrowser，
   *      `context.close()` 就是正确的关闭方式。
   *   4) attach 模式接的是**用户自己的**浏览器：只断开连接，不替用户关掉。
   *   5) 最后才 stopSidecar(...) 等子进程 exit；这一步通常几十毫秒就拿到 exit，
   *      只有浏览器赖着不退时才 WM_CLOSE → SIGKILL。
   *
   * 旧实现是「context.close() → cdpBrowser.close() → stopSidecar → proc.kill()」，
   * 两头都错：cdpBrowser.close() 根本没关浏览器，最后又用 proc.kill() 强杀（Windows =
   * TerminateProcess），Chrome 来不及写 Cookies 库 → 登录态丢；而强杀之后再碰连接就会抛
   * "Target page, context or browser has been closed"。
   */
  const close = async () => {
    const t0 = Date.now();
    await sleep(CLOSE_SETTLE_MS);

    let gracefulRequested = false;

    if (adsRuntime) {
      // AdsPower：浏览器进程归远端主机管，先断 CDP 连接再走 API 停环境
      gracefulRequested = true;
      if (cdpBrowser) {
        try { await cdpBrowser.close(); } catch { /* 连接可能已断 */ }
      }
      const { mod: fbClose } = await fbProvider(kind);
      await fbClose.adsStopBrowser(adsRuntime.profileId);
    }

    if (!gracefulRequested && cdpBrowser && sidecar) {
      // 2) 自己拉起的实例：发 CDP Browser.close，让它自己退并落盘
      try {
        const cdp = await cdpBrowser.newBrowserCDPSession();
        await cdp.send('Browser.close');
        gracefulRequested = true;
      } catch (e) {
        logger.dim(`[${account.email}] CDP Browser.close 不可用（${String(e.message || '').split('\n')[0]}），退回 context.close()`);
      }
    }

    if (!gracefulRequested) {
      // 3) 持久化 context（Playwright 托管）：关 context 就是正常关闭
      try {
        await context.close();
      } catch {
        /* 已经关了 */
      }
      if (cdpBrowser) {
        // 4) attach：只断开连接
        try {
          await cdpBrowser.close();
        } catch {
          /* 连接可能已经没了 */
        }
      }
    }

    // 5) 收尸：等它自己 exit；这里正常只要几百毫秒
    let graceful = true;
    if (sidecar) {
      graceful = await stopSidecar(sidecar.child, { graceful: true, timeoutMs: SIDECAR_STOP_TIMEOUT_MS }).catch(() => false);
    }

    const waited = Date.now() - t0;
    if (!sidecar) {
      logger.dim(`[${account.email}] 已关闭浏览器（等待 ${waited}ms）`);
    } else if (graceful) {
      logger.dim(`[${account.email}] 已优雅关闭（等待 ${waited}ms）`);
    } else {
      logger.warn(`[${account.email}] 强制关闭（超时，等待 ${waited}ms）：cookie 可能来不及落盘`);
    }

    liveSessions.delete(sessionKey);
  };

  const session = {
    account,
    sessionKey, // liveSessions 键（容器 = container:<parentId>）；关闭/判活都要用它
    profileOwner: isContainer ? profileOwner : undefined, // 容器归属（日志/审计）
    context,
    page,
    fp,
    kind,
    stealth: useStealth,
    proxy: parsed,
    // 代理决策结论：action × 是否直连，便于 UI / 审计核对「这个号到底有没有走代理」
    proxyPlan: {
      action: plan.action,
      // 这里记 kind 而不是 plan.effectiveMode：planProxy 的模式白名单里没有 edge，
      // edge 会被它归一成 sidecar（不影响代理判定，只影响这个展示字段）。
      // kind 才是这次真正起的浏览器（sidecar/edge/chrome/chromium/attach），审计按它看。
      effectiveMode: kind,
      requestedMode,
      direct: plan.direct,
      hasAuth: plan.hasAuth,
      reason: plan.reason
    },
    sidecarPort: sidecar?.port || 0,
    adsRuntime, // AdsPower 模式: { profileId, endpoint }；判活/审计用
    noExt: adsNoExt, // 本次开窗是否禁用了扩展（login 复用判定的输入之一）
    // 自己拉起的浏览器子进程：判活要用它的 exitCode（null = 还在跑）。
    // 日志里 `sidecar edge 退出 code=0` 那一行的主角就是它；挂在 session 上才能被 isSessionAlive 看到。
    child: sidecar?.child || null,
    // 时区对齐结果：远端指纹浏览器（roxy/ads）记录其随代理 IP 自动生成的真实时区，不再拿本地参考时区报错
    timezone: {
      tz: isRemoteFpKind(kind) ? tzApplied?.actual || fp.timezone : fp.timezone,
      source: isRemoteFpKind(kind) ? tzApplied?.managedBy || `${kind}-auto` : fp.timezoneSource || '',
      verified: Boolean(tzApplied?.ok),
      actual: tzApplied?.actual || '',
      geoConsistency: fp.geoConsistency || null
    },
    openedAt: Date.now(),
    close
  };
  liveSessions.set(sessionKey, session);

  const tzDisplay = isRemoteFpKind(kind) ? tzApplied?.actual || '跟随代理IP' : fp.timezone;
  const tzSrcDisplay = isRemoteFpKind(kind) ? `${kind}-auto` : fp.timezoneSource;
  const tzVerDisplay = isRemoteFpKind(kind) ? '环境托管' : tzApplied?.ok ? '已生效' : '未确认';
  logger.info(
    `[${account.email}] 实例已就绪 kind=${kind} headless=${headless} profile=${path.basename(dir)} proxy=${parsed ? maskProxy(parsed) : '直连'} 代理模式=${plan.action} 出口=${plan.direct ? '直连' : '代理'} tz=${tzDisplay} 来源=${tzSrcDisplay} tz校验=${tzVerDisplay} webrtc=${kind === 'attach' ? 'off' : webrtcPolicy}`
  );
  return session;
}

export function getSession(id) {
  return liveSessions.get(id) || null;
}

/**
 * 判活：这个 session 底下的浏览器是不是还活着。
 *
 * 为什么必须有这个函数：浏览器退出后（日志里那行 `sidecar edge 退出 code=0`）
 * `liveSessions` 里仍然留着那个 session 对象，调用方一看「有 session」就当它能用，
 * 于是每一行后续动作都变成对着空气操作，报 `Target page, context or browser has been closed`
 * 或者干脆静默无反应。复用之前先问一句「你还活着吗」是唯一可靠的判据。
 *
 * 四条判定，任一不过即「不活」：
 *   1) session 本身有 page / context —— 残缺对象/{} 不能当活的用；
 *   2) `page.isClosed()` 为 false —— Playwright 的 Page 与我们自研的 CdpPage 都实现了它，
 *      浏览器进程退出后这边立刻为 true；
 *   3) 拿得到 `context.browser()` 时，`isConnected()` 不能是 false —— connectOverCDP 在
 *      浏览器死掉后连接会断，这条比 page 更早发现「整个浏览器没了」（CdpContext 也实现了 browser()）；
 *   4) 自己拉起的 sidecar/edge 还带 child 时，`child.exitCode === null`（进程未退出）。
 *
 * 判活过程本身抛错（代理已失效、连接被拆）一律按「不活」处理，绝不向外抛 ——
 * 这个函数只出现在清理/复用决策路径上，把异常抛出去等于让「点启动」直接报错。
 */
export function isSessionAlive(session) {
  try {
    if (!session || typeof session !== 'object') return false;
    const { page, context } = session;
    if (!page || typeof page !== 'object') return false;
    if (!context || typeof context !== 'object') return false;

    // 1) 连接判活（浏览器整体没了）
    if (typeof context.browser === 'function') {
      const browser = context.browser();
      if (browser && typeof browser.isConnected === 'function' && browser.isConnected() === false) {
        return false;
      }
    }

    // 2) 子进程判活（sidecar / edge）
    const child = session.child || session.sidecar?.child || null;
    if (child && typeof child === 'object' && child.exitCode !== null && child.exitCode !== undefined) {
      return false;
    }

    // 3) 页面判活。如果原主 tab 被关了（例如子号容器里工作 tab 自闭），但浏览器仍在线且
    //    还有其他存活 tab，把 session.page 切到存活 tab，避免误判「浏览器已退出」进而错杀常开容器。
    if (typeof page.isClosed !== 'function') return false;
    if (page.isClosed() !== false) {
      if (typeof context.pages === 'function') {
        const alive = context.pages().find((p) => p && typeof p.isClosed === 'function' && p.isClosed() === false);
        if (alive) {
          session.page = alive;
          return true;
        }
      }
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

export async function closeSession(id) {
  const s = liveSessions.get(id);
  if (!s) return false;
  try {
    await s.close();
  } catch (e) {
    // 死对象上 close() 本身就会抛（Target closed / sidecar 已退出）：
    // 收尸是尽力而为，但**表项必须摘掉**，否则后面每一次「启动」都会继续复用同一个死 session。
    logger.warn(`关闭实例时出错（已忽略，强制清理）: ${String(e?.message || e).split('\n')[0].slice(0, 160)}`);
  } finally {
    liveSessions.delete(id);
  }
  return true;
}

export async function closeAllSessions() {
  const ids = [...liveSessions.keys()];
  for (const id of ids) await closeSession(id);
  return ids.length;
}

/** 人工接管窗口：把页面拉到最前（headed 模式下用户可直接操作） */
export async function focusSession(id) {
  const s = liveSessions.get(id);
  if (!s) return false;
  // 先判活：page 已经关了还去 bringToFront()，抛的是 "Target page ... has been closed"，
  // 用户看到的就是「点了没反应」。这里顺手把死 session 清掉，下次「启动」就能真重开。
  if (!isSessionAlive(s)) {
    logger.warn('置前失败：实例已失效（浏览器已退出），已清理，请重新启动');
    await closeSession(id).catch(() => false);
    return false;
  }
  try {
    await s.page.bringToFront();
    return true;
  } catch (e) {
    logger.dim(`置前失败: ${String(e?.message || e).split('\n')[0].slice(0, 160)}`);
    // 就在置前这一瞬间浏览器退出了：判一次活，死的就清掉
    if (!isSessionAlive(s)) await closeSession(id).catch(() => false);
    return false;
  }
}

/* ==================================================================== *
 * profile 管理（读大小 / 删目录）
 *
 * 为什么不用 store.js 的 profileDirFor 做删除：
 *   profileDirFor() 内部走 ensureDir()，**读一下大小就会把目录建出来**，
 *   删除/统计路径上这等于「先创建再删」，exists 断言也永远为真。
 *   这里用同一套 safeName 规则自己拼纯路径，并对 profilesDir 做包含校验。
 * ==================================================================== */

/** profiles/ 的绝对路径；所有删除动作的边界都以它为准 */
function profilesRoot() {
  return path.resolve(abs(config.profilesDir));
}

/**
 * 账号 profile 目录的纯路径（不创建目录）。
 * 越界（../、绝对路径、空邮箱导致的 'item' 兜底）一律抛错，不进 fs。
 */
export function profilePathFor(account) {
  const seed = account ? account.email || account.id : '';
  if (!seed) throw new Error('账号缺少 email/id，无法定位 profile 目录');
  const root = profilesRoot();
  const dir = path.resolve(path.join(root, safeName(seed)));
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`profile 路径越界：${dir} 不在 ${root} 之内`);
  }
  return dir;
}

/** 目录清单：{ path, bytes, files, exists } —— 不创建、不写入 */
export function profileStats(account) {
  const dir = profilePathFor(account);
  let bytes = 0;
  let files = 0;
  let exists = false;
  try {
    exists = fs.statSync(dir).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) return { path: dir, bytes: 0, files: 0, exists: false };
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        files += 1;
        try {
          bytes += fs.statSync(p).size;
        } catch {
          /* 文件刚好被删：忽略 */
        }
      }
    }
  };
  walk(dir);
  return { path: dir, bytes, files, exists: true };
}

/**
 * 删除账号的 profile 目录。
 *   1. 先算大小（删完就没得算了）
 *   2. closeSession(id) —— 浏览器还活着时目录被锁，rm 会删一半
 *   3. fs.rmSync(recursive, force) —— 幂等，目录不存在也算成功
 * 账号记录**不动**（调用方决定是 reset 还是连带删号）。
 */
export async function deleteProfile(account) {
  const dir = profilePathFor(account);
  const before = profileStats(account);
  const id = account ? account.id : '';
  let closed = false;
  if (id && liveSessions.has(id)) {
    logger.warn(`[${account.email || id}] 已关闭实例以释放 profile 锁`);
    closed = await closeSession(id);
  }
  let removed = false;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    removed = true;
  } catch (e) {
    logger.warn(`[${account?.email || id}] profile 删除失败：${e.message}`);
    throw e;
  }
  logger.info(`[${account?.email || id}] profile 已删除：${dir}（${before.files} 个文件 / ${before.bytes} 字节）`);
  return {
    path: dir,
    email: account ? account.email : '',
    freedBytes: before.bytes,
    files: before.files,
    existsBefore: before.exists,
    removed,
    closed
  };
}

/** 真删除连带清窗（2026-12-14 用户裁决）：母号/独立号删除时把它的指纹浏览器环境一起清掉——
 *  个人窗 adsProfileId + 旧版子号容器 childrenProfileId 两个 dirId 全删（先 stop 再 delete），
 *  活着的 session（个人窗 acc.id / 旧容器 container:<id>）先断，本地 profile 目录顺手清。
 *  子号绝不走这条路——池窗是共享的，删子号不碰任何窗口（见 server.js 调用点的 role 闸）。
 *  @returns {{stopped:number, deleted:string[], errors:string[], dirs:number}} */
export async function destroyAccountEnvs(account) {
  const out = { stopped: 0, deleted: [], errors: [], dirs: 0 };
  if (!account?.id) return out;
  const dirIds = [...new Set([account.adsProfileId, account.childrenProfileId].map((x) => String(x || '').trim()).filter(Boolean))];
  for (const key of [account.id, `container:${account.id}`]) {
    if (liveSessions.has(key)) {
      await closeSession(key).catch(() => false);
      out.stopped++;
    }
  }
  if (dirIds.length) {
    const mode = String(config.browserMode || 'sidecar').toLowerCase();
    const { mod: fb, name: fbName } = await fbProvider(mode);
    if (fb.adsConfigured()) {
      for (const dirId of dirIds) {
        try {
          await fb.adsStopBrowser(dirId);
          await fb.adsDeleteProfile(dirId);
          out.deleted.push(dirId);
          logger.info(`[${account.email}] ${fbName} 环境已删除: ${dirId}`);
        } catch (e) {
          out.errors.push(`${dirId}: ${String(e?.message || e).slice(0, 140)}`);
          logger.warn(`[${account.email}] ${fbName} 环境 ${dirId} 删除失败: ${String(e?.message || e).slice(0, 140)}`);
        }
      }
    } else {
      out.errors.push('指纹浏览器未配置，远端窗口未删');
    }
  }
  /* 本地 profile 目录（sidecar 模式产物）一并清——base + 旧子号容器目录 */
  for (const suffix of ['', '-children']) {
    const dir = `${profileDirFor(account)}${suffix}`;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      out.dirs++;
    } catch { /* 尽力而为 */ }
  }
  return out;
}

export function profileSize(account) {
  try {
    // 用纯路径而不是 profileDirFor：读大小不该顺手把目录建出来
    // （否则 GET /api/accounts/:id 会在每次读取时复活一个空 profile 目录，
    //   「已删干净」的断言永远为假）。
    const dir = profilePathFor(account);
    let total = 0;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          try {
            total += fs.statSync(p).size;
          } catch {
            /* ignore */
          }
        }
      }
    };
    walk(dir);
    return total;
  } catch {
    return 0;
  }
}
