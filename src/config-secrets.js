/* ------------------------------------------------------------------ *
 * 配置密钥的「脱敏往返」（2026-12-14 用户裁决）
 * ------------------------------------------------------------------
 * 背景：GET /api/config 过去是 `{ ...config }` 浅拷贝，于是 roxy/adspower 的 apiKey、
 * sms.apiKey、push.targets.*.token、auth.adminPassword 全部明文下发到浏览器——
 * 任何一个能打开控制台的账号（含 admin / 渠道页面的前端脚本）都能读到别人的密钥。
 *
 * 规则（单一一套，别在 server.js 里另写一份）：
 *   1. 出站（maskConfig）：每个密钥叶子，已配置 → 固定掩码 SECRET_MASK，未配置 → ''。
 *      掩码本身即「是否已配置」的信号，不再额外下发 xxxSet 布尔。
 *   2. 入站（stripMaskedSecrets）：PATCH 里值为掩码 = 用户没改它 → 从 patch 里删掉，
 *      deepMerge 后保留原值。清空输入框 → 空字符串 → 真的清掉。
 *
 * 掩码语义的代价：真实密钥若恰好等于 8 个星号会被当成「未修改」，可忽略。
 * 纯函数、零依赖——scripts/test-config-secrets.js 直接单测这两个函数。
 * ------------------------------------------------------------------ */

export const SECRET_MASK = '********';

/** 已配置 → 掩码；空/缺省 → 空串（模板里就是空，保持原样语义） */
const maskStr = (v) => (String(v ?? '').trim() ? SECRET_MASK : '');

/** 密钥叶子的位置：对象路径。push 目标名是动态的，单独处理。 */
const SECRET_PATHS = [
  ['auth', 'adminPassword'],
  ['adspower', 'apiKey'],
  ['roxy', 'apiKey'],
  ['sms', 'apiKey'],
  ['smsSend', 'apiKey']
];

/** 生成 GET /api/config 的对外视图：只把密钥叶子换成掩码，其余原样引用。 */
export function maskConfig(cfg = {}) {
  const out = { ...cfg };
  for (const [section, key] of SECRET_PATHS) {
    if (out[section] && typeof out[section] === 'object') {
      out[section] = { ...out[section], [key]: maskStr(out[section][key]) };
    }
  }
  // 已升级的 settings.json 仍可能保留旧 HTTP Basic 口令。
  if (out.auth && typeof out.auth === 'object') delete out.auth.password;
  const targets = cfg.push?.targets;
  if (targets && typeof targets === 'object') {
    out.push = {
      ...cfg.push,
      targets: Object.fromEntries(
        Object.entries(targets).map(([id, t]) => [
          id,
          {
            ...(t || {}),
            token: maskStr(t?.token),
            /* password 只在字段已存在时参与掩码——不存在的目标不凭空造 password:'' 叶子 */
            ...(t && Object.hasOwn(t, 'password') ? { password: maskStr(t.password) } : {})
          }
        ])
      )
    };
  }
  return out;
}

/** 就地删除 patch 里等于掩码的字段（= 用户没改），返回同一个对象。 */
export function stripMaskedSecrets(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  for (const [k, v] of Object.entries(node)) {
    if (v === SECRET_MASK) delete node[k];
    else if (v && typeof v === 'object' && !Array.isArray(v)) stripMaskedSecrets(v);
  }
  return node;
}

/** 单个表单值 → 可直接交给探测接口的值：掩码/空串都算「没填，用已存的」。 */
export function unmaskField(v) {
  const s = String(v ?? '').trim();
  return !s || s === SECRET_MASK ? undefined : s;
}
