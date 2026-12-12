/**
 * 按动作分级的代理策略（纯函数）。
 *
 * 存在的原因：`config.proxy.requireForLogin` 原本是一个全局开关，`runner.ensureSession()`
 * 对所有 action 一视同仁地 `openProfile(account)` 不传 opts，于是浏览器层只能读全局默认
 * `requireForLogin: true` —— 连 `probe`（只读核对登录态）和 `warmup`（访问几个无害站点）
 * 都在无代理账号上被 `requires-proxy` 拦死。这两类动作既不提交凭据也不改账号状态，
 * 拦它们只会让「先看看这个号还活着吗」这种最低风险的操作无法进行。
 *
 * 这里把「哪个动作必须走代理」收成一张可测的表，`proxy-policy` 只判策略，
 * 真正拒绝启动仍然由 `src/browser.js` → `src/proxy-plan.js` 执行，不放宽任何一条既有校验：
 *   - 必检动作（login/chain/family/familyaccept/payments/qrdowngrade）默认仍然要求代理
 *   - 只读/本地动作（launch/close/verify/probe/warmup）不强制代理
 *   - 未知动作保守放行，交给 browser 层其它校验兜底
 *
 * 纯函数：不读文件、不读全局 config、不改入参。`config` 由调用方显式传入。
 */

/** 会提交凭据或改动账号状态的动作：默认必须走代理 */
export const PROXY_REQUIRED_ACTIONS = ['login', 'chain', 'family', 'familyremove', 'familycancel', 'familyaccept', 'familysetup', 'payments', 'qrdowngrade', 'agauth', 'agprobe', 'agyquota', 'gcpunlock', 'precheck', 'cloudcheck', 'shellunlock'];

/** 只读 / 本地动作：不碰凭据提交，不强制代理。
 *  watchlogin 监听人工登录、自身不导航也不提交凭据（ensureSession 用的是 'probe' 档） */
export const PROXY_OPTIONAL_ACTIONS = ['launch', 'close', 'verify', 'probe', 'warmup', 'watchlogin', 'childenv', 'containerscan', 'familysync'];

const REQUIRED = new Set(PROXY_REQUIRED_ACTIONS);
const OPTIONAL = new Set(PROXY_OPTIONAL_ACTIONS);

/** 只读动作的统一理由文案 */
const READONLY_REASON = '只读/本地动作，不强制代理';

function normalizeAction(action) {
  return String(action == null ? '' : action)
    .trim()
    .toLowerCase();
}

/** 全局总开关：只有显式写成 false 才算关掉，缺省/未配置一律视为 true */
function requireForLoginEnabled(config) {
  const raw = config && typeof config === 'object' ? config.proxy : null;
  if (!raw || typeof raw !== 'object') return true;
  return raw.requireForLogin !== false;
}

/**
 * 判定某个动作是否需要代理。
 *
 * @param {string} action runner 的动作名，如 'login' / 'probe'
 * @param {{proxy?: {requireForLogin?: boolean}}} [config] 生效配置（传 `config` 对象本身即可）
 * @returns {{action: string, requireProxy: boolean, reason: string}}
 */
export function proxyPolicyFor(action, config = {}) {
  const name = normalizeAction(action);
  const switchOn = requireForLoginEnabled(config);

  if (REQUIRED.has(name)) {
    if (!switchOn) {
      return {
        action: name,
        requireProxy: false,
        reason: `${name} 会提交凭据/改动账号状态，但 config.proxy.requireForLogin=false，按全局开关放行`
      };
    }
    return {
      action: name,
      requireProxy: true,
      reason: `${name} 会提交凭据/改动账号状态，必须走代理（config.proxy.requireForLogin 未关闭）`
    };
  }

  if (OPTIONAL.has(name)) {
    return {
      action: name,
      requireProxy: false,
      reason: `${name} 是${READONLY_REASON}`
    };
  }

  return {
    action: name,
    requireProxy: false,
    reason: `未知动作 ${name || '(空)'}，${READONLY_REASON}（保守放行，由 browser 层其它校验兜底）`
  };
}

/**
 * 给日志用的一行中文描述。`runner.ensureSession()` 在新开实例前打这一行，
 * 事后能直接从日志回答「这次为什么被拦 / 为什么放行」。
 *
 * @param {string} action
 * @param {{proxy?: {requireForLogin?: boolean}}} [config]
 * @returns {string} 非空中文串，含动作名与最终判定
 */
export function describePolicy(action, config = {}) {
  const raw = String(action == null ? '' : action).trim();
  const policy = proxyPolicyFor(raw, config);
  const verdict = policy.requireProxy ? '要求代理，无代理将拒绝启动' : '不强制代理，无代理可直连';
  const shown = raw && raw.toLowerCase() !== raw ? `${raw}/${policy.action}` : policy.action || '(空)';
  return `[代理策略] ${shown} → ${verdict}（${policy.reason}）`;
}

export default proxyPolicyFor;
