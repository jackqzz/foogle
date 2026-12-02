/**
 * 执行链路的「纯判定层」。
 *
 * 这里只放无副作用、无浏览器依赖的函数：母号/子号/独立号该怎么跑、
 * 一次母号链路最多邀请几个子号、哪些子号要入队后续任务、
 * 哪些结果才真正算「关闭了支付资料」。
 *
 * 刻意不 import browser.js / playwright / store.js —— 这样
 * scripts/test-chain-plan.js 可以在不起 Chrome 的前提下覆盖真实判定逻辑
 * （runner.js 直接复用这些函数，测试测的就是线上跑的那份代码）。
 */

/** Google 家庭 6 人含管理员 → 一母最多 5 子 */
export const DEFAULT_CAPACITY = 5;

/** 子号「接受家庭邀请」的动作名，必须和 runner.js 的 ACTIONS 保持一致 */
export const CHILD_ACCEPT_ACTION = 'familyaccept';

const isObj = (v) => Boolean(v) && typeof v === 'object';
const lower = (v) => String(v ?? '').trim().toLowerCase();

/** capacity 归一化：非法 / 0 / 负数一律回落默认 5 */
export function normalizeCapacity(value, fallback = DEFAULT_CAPACITY) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/**
 * 计划一次链路，不产生任何副作用。
 *
 * 判定：
 *   role === 'master'                          → master
 *   role !== 'child' 且名下有子号               → master（隐式母号）
 *   role === 'child' 且有 parentId              → child
 *   其余                                        → solo（保持旧行为）
 *
 * @param {object} account 当前账号
 * @param {object[]} children 候选子号（通常来自 listAccounts({parentId: account.id})）
 * @param {{capacity?: number}} [opts]
 * @returns {{
 *   mode: 'master'|'child'|'solo',
 *   invitees: string[],
 *   truncated: number,
 *   overflowChildren: string[],
 *   enqueue: {accountId: string, action: string}[],
 *   warnings: {code: string, message: string}[]
 * }}
 */
export function planChain(account, children, { capacity } = {}) {
  const acc = isObj(account) ? account : {};
  const id = String(acc.id ?? '');
  const selfEmail = lower(acc.email);
  const list = Array.isArray(children) ? children.filter(isObj) : [];
  const cap = normalizeCapacity(capacity ?? acc.capacity ?? DEFAULT_CAPACITY);

  const warnings = [];

  // 只认 parentId 指向自己的子号。account 没有 id（半成品对象 / 单测桩）时
  // 退化成信任入参，避免整条链路因为缺 id 直接空转。
  const owned = id ? list.filter((c) => String(c.parentId ?? '') === id) : list.slice();

  const seen = new Set();
  const candidates = [];
  for (const child of owned) {
    const email = lower(child.email);
    if (!email) {
      warnings.push({
        code: 'child_no_email',
        message: `子号 ${String(child.id ?? '?')} 没有邮箱，已跳过邀请`
      });
      continue;
    }
    if (email === selfEmail) continue; // 自己邀请自己没有意义
    if (seen.has(email)) continue; // 同一邮箱重复录入只算一个名额
    seen.add(email);
    candidates.push({ accountId: String(child.id ?? ''), email });
  }

  const role = String(acc.role ?? '');
  const hasParent = Boolean(String(acc.parentId ?? '').trim());

  let mode = 'solo';
  if (role === 'master' || (role !== 'child' && owned.length > 0)) mode = 'master';
  else if (role === 'child' && hasParent) mode = 'child';

  if (role === 'child' && !hasParent) {
    warnings.push({
      code: 'child_no_parent',
      message: '子号没有 parentId，按独立号执行（先去母号上重新绑定再跑链路）'
    });
  }

  // 子号 / 独立号不邀请任何人，也不入队
  if (mode !== 'master') {
    return { mode, invitees: [], truncated: 0, overflowChildren: [], enqueue: [], warnings };
  }

  const kept = candidates.slice(0, cap);
  const overflow = candidates.slice(cap);

  if (overflow.length) {
    warnings.push({
      code: 'over_capacity',
      message: `母号容量 ${cap}，${overflow.length} 个子号没有名额: ${overflow.map((c) => c.email).join(', ')}`
    });
  }

  return {
    mode,
    invitees: kept.map((c) => c.email),
    truncated: overflow.length,
    overflowChildren: overflow.map((c) => c.email),
    enqueue: kept.map((c) => ({ accountId: c.accountId, action: CHILD_ACCEPT_ACTION })),
    warnings
  };
}

/**
 * 把计划里的入队项按顺序提交出去（runner.submit 的纯适配层）。
 * 顺序必须稳定：先邀请成功的先接受。
 *
 * @param {{enqueue?: {accountId: string, action: string}[]}} plan
 * @param {string} masterId
 * @param {(payload: {accountId: string, action: string, params: object}) => any} submit
 */
export function applyPlanQueue(plan, masterId, submit) {
  const items = Array.isArray(plan?.enqueue) ? plan.enqueue : [];
  if (typeof submit !== 'function') throw new TypeError('applyPlanQueue 需要一个 submit 函数');
  const out = [];
  for (const item of items) {
    out.push(submit({ accountId: item.accountId, action: item.action, params: { masterId } }));
  }
  return out;
}

/**
 * 「真正执行过关闭动作」才算数：只有 state === 'closed'。
 * already_closed / no_profile 属于本来就不需要关，只记 history，不给计数灌水。
 */
export function countsAsClosed(state) {
  return lower(state) === 'closed';
}

/**
 * 支付资料的统计/状态判定（纯函数，runner.doPayments 直接用）。
 * - countClosed: 是否给 stats.paymentsClosed +1
 * - statusOk:    是否把账号状态写成 logged_in
 */
export function paymentsStatDecision(result) {
  const state = String(result?.state ?? '').trim();
  const ok = Boolean(result?.ok);
  const closed = countsAsClosed(state);
  return {
    state,
    ok,
    countClosed: ok && closed,
    statusOk: ok && (closed || state === 'already_closed' || state === 'no_profile'),
    historyOnly: ok && !closed
  };
}
