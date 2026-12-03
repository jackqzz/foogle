import { parseProxy, toPlaywrightProxy } from './proxy.js';

/**
 * 代理决策（纯函数）。
 *
 * 存在的原因：`config.browserMode` 默认是 `sidecar`，而 sidecar 是靠 Chrome 的
 * `--proxy-server` 起进程的——这个开关**不能带账号密码**。旧代码在遇到带认证的代理串时
 * 把 proxyServer 置成 null 只留一行 warn，于是浏览器实际走本机直连：住宅代理最常见的
 * `user:pass` 形态一夜之间全部失效，多个账号在 Google 侧共用同一个出口 IP，代理隔离
 * 形同虚设。同样地，`account.proxy` 为空时也是直接直连、同样共享本机 IP。
 *
 * 这里把「用什么模式、走不走代理、能不能启动」收成一个可测的判定，浏览器层只执行结果：
 *   - 带认证 + sidecar → 默认切 chrome（Playwright 的 proxy 支持 username/password）
 *   - 策略要求但没代理 → ok:false，让上层抛错并写 statusDetail，绝不静默直连
 *   - 真要降级直连，必须是配置里显式写了 authInSidecar:'direct'，且上层要 warn
 *
 * 纯函数：不读文件、不读全局 config、不改 account。
 *
 * @param {{proxy?: string}} account 账号对象，只读 `proxy` 字段
 * @param {'sidecar'|'edge'|'chrome'|'chromium'|'attach'} browserMode 期望的浏览器模式
 * @param {{
 *   requireProxy?: boolean,                        // true = 没配代理就拒绝启动
 *   authInSidecar?: 'switch-chrome'|'error'|'direct', // sidecar 撞上带认证代理时的策略
 *   parsed?: object|null                           // 可选：已解析的代理，省一次解析
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   proxyServer: string|null,
 *   playwrightProxy: object|null,
 *   effectiveMode: 'sidecar'|'edge'|'chrome'|'chromium'|'attach',
 *   action: 'direct'|'sidecar-proxy'|'switch-chrome'|'requires-proxy'|'attach-ignore',
 *   reason: string,
 *   hasAuth: boolean,
 *   direct: boolean
 * }}
 */
export function planProxy(account, browserMode, opts = {}) {
  // 'edge' 必须在这里：漏了就会被下面的兜底归一成 'sidecar'，
  // effectiveMode 显示成 sidecar（真实起的是 msedge.exe + Playwright proxy），日志与审计全部对不上。
  const MODES = ['sidecar', 'edge', 'chrome', 'chromium', 'attach', 'roxy', 'ads'];
  const requested = String(browserMode || 'sidecar').toLowerCase();
  const mode = MODES.includes(requested) ? requested : 'sidecar';

  const AUTH_POLICIES = ['switch-chrome', 'error', 'direct'];
  const rawPolicy = String(opts.authInSidecar || '').toLowerCase();
  const authInSidecar = AUTH_POLICIES.includes(rawPolicy) ? rawPolicy : 'switch-chrome';

  const requireProxy = opts.requireProxy === true;

  const rawProxy = account && account.proxy != null ? String(account.proxy).trim() : '';
  const parsed = rawProxy ? opts.parsed || parseProxy(rawProxy) : null;

  const plan = {
    ok: true,
    proxyServer: null,
    playwrightProxy: null,
    effectiveMode: mode,
    action: 'direct',
    reason: '',
    hasAuth: Boolean(parsed && parsed.hasAuth),
    direct: false
  };

  /* ---------------- 0. roxy / ads：代理内嵌在远端指纹浏览器环境配置里（start 时已注入），
     playwright/CDP 侧一律不再携带，否则一次连接走两层代理 ---------------- */
  if (mode === 'roxy' || mode === 'ads') {
    const providerLabel = mode === 'roxy' ? 'Roxy' : 'AdsPower';
    plan.action = mode === 'roxy' ? 'roxy-embedded' : 'ads-embedded';
    plan.direct = !parsed;
    plan.reason = parsed ? `代理由 ${providerLabel} 环境携带` : `未配置代理，${providerLabel} 环境直连`;
    return plan;
  }

  /* ---------------- 1. attach：接管别人的实例，代理不归我们管 ---------------- */
  if (mode === 'attach') {
    plan.action = 'attach-ignore';
    plan.effectiveMode = 'attach';
    plan.reason = '接管外部实例，代理由原实例决定';
    return plan;
  }

  /* ---------------- 2. 没有可用代理 ---------------- */
  if (!parsed) {
    // 代理串写了但解析不出来（缺端口、IPv6 裸地址、错别字……）也当配置错误处理：
    // 静默直连正是这条链路上最贵的 bug，宁可启动失败让人看到。
    if (rawProxy) {
      plan.ok = false;
      plan.action = 'requires-proxy';
      plan.reason = `代理串无法解析（${redactProxy(rawProxy)}），已按策略拒绝启动以免直连`;
      return plan;
    }
    if (requireProxy) {
      plan.ok = false;
      plan.action = 'requires-proxy';
      plan.reason = '该账号未配置代理，已按策略拒绝启动';
      return plan;
    }
    plan.action = 'direct';
    plan.direct = true;
    plan.reason = '未配置代理，走直连';
    return plan;
  }

  /* ---------------- 3. 有代理、无认证 ---------------- */
  if (!parsed.hasAuth) {
    plan.action = 'sidecar-proxy';
    plan.direct = false;
    if (mode === 'sidecar') {
      plan.proxyServer = parsed.server;
      plan.effectiveMode = 'sidecar';
      plan.reason = 'sidecar 模式通过 --proxy-server 带代理（无认证）';
    } else {
      plan.playwrightProxy = toPlaywrightProxy(parsed);
      plan.effectiveMode = mode;
      plan.reason = `${mode} 模式通过 Playwright proxy 带代理（无认证）`;
    }
    return plan;
  }

  /* ---------------- 4. 有代理、有认证 ---------------- */
  if (mode === 'sidecar') {
    if (authInSidecar === 'error') {
      plan.ok = false;
      plan.action = 'requires-proxy';
      plan.reason = 'sidecar 不支持带账号密码的代理，策略=error';
      return plan;
    }
    if (authInSidecar === 'direct') {
      plan.action = 'direct';
      plan.direct = true;
      plan.reason = 'sidecar 不支持带账号密码的代理，策略=direct：已显式降级为直连';
      return plan;
    }
    plan.action = 'switch-chrome';
    plan.effectiveMode = 'chrome';
    plan.playwrightProxy = toPlaywrightProxy(parsed);
    plan.direct = false;
    plan.reason = 'sidecar 不支持带认证代理，已自动切 chrome 模式';
    return plan;
  }

  plan.action = 'sidecar-proxy';
  plan.playwrightProxy = toPlaywrightProxy(parsed);
  plan.effectiveMode = mode;
  plan.direct = false;
  plan.reason = `${mode} 模式通过 Playwright proxy 带认证代理`;
  return plan;
}

/** 日志里不要落明文密码：user:pass 只留 user */
function redactProxy(raw) {
  let s = String(raw).trim();
  s = s.replace(/^([^:@\s]+):(\d+):([^:\s]+):.+$/, '$1:$2:$3:***'); // host:port:user:pass
  s = s.replace(/(\w+:\/\/)?([^:/@\s]+):([^@]*)@/g, '$1$2:***@'); // scheme://user:pass@host:port
  return s;
}

export default planProxy;
