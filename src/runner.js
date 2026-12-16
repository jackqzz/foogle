import crypto from 'node:crypto';
import { sameGoogleAccount } from './util/gmail.js';
import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { logger } from './util/log.js';
import { sleep } from './util/fsx.js';
import { QrDelivery } from './qr-delivery.js';
import { getAccount, setStatus, patchAccount, addHistory, bumpStat, listAccounts, sessionKeyOf, importAccounts, idForEmail } from './store.js';
import { getPoolContainer, effectiveProxyOf, deadReasonOf, removeAccountsEx, poolOccupancy, qrSessionOpen, qrSessionVerifying, qrSessionResolve, qrSessionClaim } from './store.js';
import { poolPseudoAccount, assignChildToPool, markPoolFull } from './pool.js';
import { openProfile, getSession, closeSession, closeAllSessions, isSessionAlive, focusSession, liveSessions, ensureChildrenEnv, destroyAccountEnvs } from './browser.js';
import { proxyPolicyFor, describePolicy, PROXY_REQUIRED_ACTIONS } from './proxy-policy.js';
import { probeLogin, saveStorageState, readSignedInEmails, listBrowserAccountsProto } from './google/session.js';
import { loginGoogle, watchForLogin } from './google/login.js';
import { verifyContainerAccount, unconfirmedSession } from './google/container-identity.js';
import { inspectMaster } from './google/inspect.js';
import { inviteFamilyBatch, readFamilyOverview, acceptFamilyInvite, removeFamilyMember, createFamilyGroup, enableOneSharing } from './google/family.js';
import { closePaymentsProfile, probePaymentsProfile } from './google/payments.js';
import { shot, dumpDom, goto, pageText } from './google/common.js';
import { downgradeQr, isQrChallengeUrl } from './google/qr-downgrade.js';
import { runSmsVerification } from './google/sms-verify.js';
import { LaoshiSms } from './google/laoshi-sms.js';
import { planChain, applyPlanQueue, countsAsClosed, paymentsStatDecision } from './chain-plan.js';
import { authorizeAntigravity } from './google/agauth.js';
import { runContainerStep, classifyCloudShellPage, detectBoundPhoneChallenge, challengeToSms, waitChallengeTab } from './container-workbench.js';
export { classifyCloudShellPage, detectBoundPhoneChallenge } from './container-workbench.js';
import { probeAntigravityRequest, probeAntigravityUnlock } from './google/antigravity.js';

// 纯判定层从 runner 再导出，调用方/测试都能 `import { planChain } from './runner.js'`
export { planChain, applyPlanQueue, countsAsClosed, paymentsStatDecision } from './chain-plan.js';

/**
 * 全部可用动作。
 * watchlogin = 只监听人工登录，**绝不导航**（用户已经在窗口里手动过验证码时用它，
 * 见 src/google/login.js#watchForLogin 的事故注释）。它与 login 的区别就是这一点。
 */
export const ACTIONS = [
  'launch',
  'close',
  'verify',
  'login',
  'watchlogin',
  'qrdowngrade',
  'family',
  'familyremove',
  'familyaccept',
  'familysetup',
  'payments',
  'probe',
  'warmup',
  'chain',
  'agauth',
  'agprobe',
  'agyquota',
  'gcpunlock',
  'cloudcheck',
  'shellunlock',
  'childenv',
  'containerscan',
  'precheck',
  'familycancel',
  'familysync',
];

export const QR_REFRESH_LIMIT = 3;
/* QR 陈旧判定阈值：无活动任务且 QR 图超过此龄 → qr-status 兜底清 qr_failed。
   2026-12-12 用户裁决取消倒计时/自动换新（全程手动「换一张」），本值只剩残留清理语义。 */
export const QR_REFRESH_INTERVAL_MS = 300_000;

/* ------------------------------------------------------------------ *
 * 复用实例的代理升级判定（纯函数，可独立测试）
 * ------------------------------------------------------------------ */

/**
 * 判断「复用已有实例」时是否要关窗重建。
 *
 * 默认不重建，只警告。原因：主路径就是「开真实 Chrome → 点按钮 → 填表单」，
 * 关掉用户已经打开的窗口重开（窗口闪一下、页面/滚动位置全丢）比「复用这个直连窗口」
 * 打扰得多。所以 direct 实例撞上必检动作时，默认复用 + `logger.warn` 一行说明，
 * 让日志能回答「这次 login 为什么没走代理」。
 *
 * 保留 opt-in：`config.proxy.rebuildOnDirectForLogin === true` 才走原来的重建路径
 * （那条路径是修「launch 直连 → login 复用绕过代理」用的，需要真隔离时再打开）。
 *
 * 判定顺序（先豁免、后判定）：
 *   1. 没有实例 → 不重建（调用方直接走新开分支）
 *   2. attach 接管的外部实例 → 永远不重建（关掉会掐掉用户自己的浏览器）
 *   3. proxyPlan 缺失/形状不对（老 session 对象）→ 按「未知」处理，不重建，只提示跳过检查
 *   4. proxyPlan.direct === true（直连实例）：
 *      4a. 只读/本地动作 → 安静复用（直连本来就够用）
 *      4b. 带凭据动作 + `rebuildOnDirectForLogin:true` + 策略要求代理 → 老的关窗重建路径
 *      4c. 带凭据动作的默认路径 → `rebuild:false` + `warn:true`，复用直连实例、只警告
 *   5. proxyPlan.direct === false → 已经走代理，不重建
 *
 * 注意 4c 是「只提示」那一环：它与 `requireForLogin` 无关，只要动作会提交凭据就提示，
 * 否则把全局开关关掉之后，这条警告永远打不出来，静默降级就没人看见。
 *
 * 纯函数：不读全局 config、不改 `existing` / `config`，判定所需配置由调用方传入。
 *
 * @param {string} action 本次要跑的动作（'login' / 'probe' / ...）
 * @param {{kind?: string, proxyPlan?: {direct?: boolean, action?: string, reason?: string}}} existing 现有 session
 * @param {{proxy?: {requireForLogin?: boolean, rebuildOnDirectForLogin?: boolean}}} [config] 生效配置（传 `config` 对象本身）
 * @returns {{rebuild: boolean, warn: boolean, reason: string, proxyPlanKnown: boolean}}
 *   `warn:true` 表示「复用可以，但这次动作不会走代理」，调用方据此打一行 warn、不关窗；
 *   `proxyPlanKnown:false` 表示代理信息不可用（第 4 条），调用方据此只打 dim 日志、不关窗。
 */
export function shouldRebuildForProxy(action, existing, config = {}) {
  const name = String(action == null ? '' : action).trim() || '(空)';
  const policy = proxyPolicyFor(action, config);
  // opt-in 开关：只有显式 true 才恢复「直连实例撞上必检动作就关窗重建」的老行为
  const rebuildOptIn = Boolean(config && typeof config === 'object' && config.proxy && config.proxy.rebuildOnDirectForLogin === true);
  // 会提交凭据/改账号状态的动作：复用直连实例时必须提示（只读动作不吵）
  const credentialAction = PROXY_REQUIRED_ACTIONS.includes(policy.action);

  // 1. 没有实例：复用分支不该被调用，返回「不重建」，调用方自然落到新开分支
  if (!existing) {
    return {
      rebuild: false,
      warn: false,
      reason: `没有可复用的实例，${name} 直接新开`,
      proxyPlanKnown: true
    };
  }

  // 2. attach：接管的是用户/别的工具起的实例，参数与进程都不归我们管，绝不重建
  if (existing.kind === 'attach') {
    return {
      rebuild: false,
      warn: false,
      reason: `${name} 要求代理，但现有实例是 attach 接管的外部浏览器，不重建（关掉会影响用户自己的窗口）`,
      proxyPlanKnown: true
    };
  }

  // 3. proxyPlan 不可用：按「未知」处理，宁可留着窗口也不乱关
  const plan = existing.proxyPlan;
  if (!plan || typeof plan !== 'object' || typeof plan.direct !== 'boolean') {
    return {
      rebuild: false,
      warn: false,
      reason: `现有实例的 proxyPlan 缺失或不可读，${name} 的代理要求无法核对，跳过检查、保留窗口`,
      proxyPlanKnown: false
    };
  }

  // 4. 直连实例：默认复用，不关窗
  if (plan.direct === true) {
    // 4a. 只读/本地动作：直连本来就够用，安静复用
    if (!credentialAction) {
      return {
        rebuild: false,
        warn: false,
        reason: `${name} 不要求代理，保留现有直连实例（${policy.reason}）`,
        proxyPlanKnown: true
      };
    }
    // 4b. 带凭据动作 + opt-in + 策略要求代理 → 老的「关窗按代理重建」路径
    if (rebuildOptIn && policy.requireProxy) {
      return {
        rebuild: true,
        warn: true,
        reason: `现有实例是直连建立的（proxyPlan.direct=true），${name} 要求代理；config.proxy.rebuildOnDirectForLogin=true，关闭后按代理重建`,
        proxyPlanKnown: true
      };
    }
    // 4c. 带凭据动作的默认路径：复用 + 显眼警告，绝不关窗
    return {
      rebuild: false,
      warn: true,
      reason: policy.requireProxy
        ? `现有实例是直连建立的（proxyPlan.direct=true），本次 ${name} 不会走代理；默认不关窗重建，直接复用这个直连实例（要改回重建：config.proxy.rebuildOnDirectForLogin=true）`
        : `现有实例是直连建立的（proxyPlan.direct=true），本次 ${name} 不要求代理（config.proxy.requireForLogin=false），复用这个直连实例，出口仍是本机 IP`,
      proxyPlanKnown: true
    };
  }

  // 5. 已经走代理
  return {
    rebuild: false,
    warn: false,
    reason: `现有实例已走代理（proxyPlan.direct=false），满足 ${name} 的代理要求，保留`,
    proxyPlanKnown: true
  };
}

const STATUS_FROM_LOGIN = {
  logged_in: 'logged_in',
  post_login_prompt: 'logged_in', // 已通过认证进入 gds.google.com 资料补全页
  session_unconfirmed: 'session_unconfirmed',
  otp_required: 'otp_required',
  totp_ready: 'otp_required',
  recovery_email: 'needs_verification', // 辅助邮箱确认页未能自动通过时归入人工验证
  needs_verification: 'needs_verification',
  sms_required: 'sms_required', // 二维码已降级成短信，等收码
  captcha: 'captcha',
  qr_challenge: 'qr_challenge', // 二维码挑战（降级已试过仍回到二维码页，classify 原样透传）
  bad_password: 'bad_password',
  blocked: 'blocked',
  session_limit: 'error', // 容器撞 Google 会话上限且改派/重试失败——号是活的，错在池满
  logged_out: 'logged_out', // 跳出登录流 = 未登录；缺这键会被 `|| 'error'` 兜成面板上的「错误」
  suspended: 'suspended',
  no_account: 'bad_password',
  unknown: 'error',
  error: 'error'
};

/* ------------------------------------------------------------------ *
 * 人机检测（precheck）与死号门禁
 *
 * 运营规则（用户定的）：登录流程撞人机挑战（captcha/二维码/需人工/被拦）
 * = 账号不可用（"跳人机 = 已封"）。只对**子号**生效——母号保留人工接管路径。
 * 死判定写 account.screen={state:'dead'|'ok'|'unknown', reason, detail, checkedAt}
 * + status='dead'；判死的子号被 DEAD_GATE 动作全部拒执行。
 * 注意：precheck 本身不在门禁里（允许复检），只读动作也不在门禁里。
 * ------------------------------------------------------------------ */
const SCREEN_DEAD_STATES = new Set([
  'captcha',
  'needs_verification',
  'qr_challenge',
  'sms_required',
  'blocked',
  'suspended',
  'bad_password',
  'no_account'
]);
// 死号禁止的动作：一切会提交凭据/依赖登录态的浏览器动作
const DEAD_GATE = new Set(['login', 'familyaccept', 'familysetup', 'payments', 'chain', 'watchlogin', 'qrdowngrade', 'agauth', 'gcpunlock', 'cloudcheck', 'shellunlock']);
/* 轻量并行动作池（2026-12-10 用户裁决）：agauth/gcpunlock/shellunlock 各占容器窗内独立 tab，
   多 tab 不互踩；agprobe 纯 Node 链式调用连窗都不用——均不占 busyContainers、
   不挤全局 max 槽位，共享 config.parallelConcurrency（默认 8，12-11 加入 agprobe）。
   前提：doShellUnlock 在池容器里必须用独立 gate tab（见函数内注释），回落 session.page 会互踩导航。
   已知边角：cloudcheck 的 context 级移动 UA 武装是串行动作里的共享副作用，
   与并行的 shellunlock 同窗时会短暂影响其请求——cloudcheck 属低频手动操作，暂接受。 */
const PARALLEL_ACTIONS = new Set(['agauth', 'agprobe', 'agyquota', 'gcpunlock', 'shellunlock', 'familyaccept']);

/** 被母号踢出家庭的子号 = 死号（2026-12-12 用户裁决）：统一经本函数打标，
 *  deadReasonOf 命中 → 清理死号/周期自动清理会捞走。幂等可重复打。 */
async function markChildFamilyKicked(childAcc, masterEmail) {
  if (!childAcc) return;
  const prev = getAccount(childAcc.id)?.screen || {};
  await patchAccount(childAcc.id, {
    inviteState: 'none',
    lastCheckAt: Date.now(),
    screen: { ...prev, state: 'dead', reason: 'family_kicked', detail: `已被母号 ${masterEmail} 踢出家庭组`, checkedAt: Date.now() },
    status: 'dead',
    statusDetail: `已被 ${masterEmail} 踢出家庭组`
  });
}

/** 写 screen 档案（仅子号）；dead 同步 status='dead'。返回 state */
async function writeScreen(account, state, reason, detail) {
  if (!account?.parentId) return state;
  const prev = getAccount(account.id)?.screen || {};
  const patch = {
    screen: { ...prev, state, reason: String(reason || ''), detail: String(detail || ''), checkedAt: Date.now() }
  };
  if (state === 'dead') {
    patch.status = 'dead';
    patch.statusDetail = `人机检测判死: ${reason}${detail ? `（${String(detail).slice(0, 80)}）` : ''}`;
  }
  await patchAccount(account.id, patch);
  return state;
}

/** 把登录结果翻译成 screen 记录并落盘（仅子号）；返回 'ok'|'dead'|'unknown' */
async function markScreenFromLogin(account, r) {
  if (!account?.parentId) return r?.ok ? 'ok' : 'unknown'; // 只筛子号
  const state = r?.ok ? 'ok' : SCREEN_DEAD_STATES.has(r?.state) ? 'dead' : 'unknown';
  return writeScreen(account, state, r?.ok ? '' : r?.state || 'unknown', r?.detail || '');
}

function usesContainerWorkbench(action, account, job) {
  /* 母号容器废除后：parentId 不再蕴含容器关系（2026-12-07），仅显式 containerParent 参数走工作台 */
  return Boolean(job?.params?.containerParent);
}

function ownsChildSession(session, target) {
  return target.container && session?.kind !== 'attach' && session?.sessionKey === target.key && session?.profileOwner?.id === target.owner.id;
}

export class Runner {
  constructor() {
    this.bus = new EventEmitter();
    this.bus.setMaxListeners(0);
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
    this.activeParallel = 0;
    /* 待扫码 QR 队列：每产一张 QR 推一条 {accountId, at}（同号去重后置顶到队尾），
       /api/qr-queue 给扫码台页面消费；条目在账号离开 manual_qr 后懒清理。 */
    this.qrQueue = [];
    /* QR 挑战 tab 归属表 Map<page, accountId>（2026-12-14 tab 泄漏治理）：
       池窗共享 context，清扫只能关「无主的陈旧挑战页」，绝不动别家并发 job 正用的。 */
    this.qrChallengeTabs = new Map();
    this.busy = new Set();
    this.busyContainers = new Set();
    this.manualSteps = new Map();
    this.cancelled = new Set();
  }

  on(ev, fn) {
    this.bus.on(ev, fn);
    return this;
  }

  emit(ev, payload) {
    this.bus.emit(ev, payload);
  }

  jobList(limit = 60) {
    const newest = [...this.jobs.values()].reverse();
    const waiting = newest.filter(j => j.manual);
    return waiting.concat(newest.filter(j => !j.manual).slice(0, Math.max(0, limit - waiting.length)));
  }

  stats() {
    const all = [...this.jobs.values()];
    return {
      queued: this.queue.length,
      active: this.active,
      activeParallel: this.activeParallel,
      done: all.filter((j) => j.state === 'done').length,
      review: all.filter((j) => j.state === 'review').length,
      failed: all.filter((j) => j.state === 'failed').length
    };
  }

  /**
   * 入队一个动作。
   *
   * **同账号同动作去重**：排队的（queued）和正在跑的（running）都算「已有任务」，重复提交直接抛
   * `DUPLICATE_JOB`，由 server.js 转成 409。为什么不静默合并：用户连点 5 次的语义是「我以为没反应」，
   * 静默返回同一个 job 会让他以为点了 5 次都在排队；抛错 + existingJobId 才能让界面说清「已经在跑了」。
   *
   * 为什么必须去重（真实事故：任务越开越多，同一个账号排着 3 个 login）：
   * runner 是串行的，login 有副作用 —— 第一个刚做完，第二个又打开一次登录页，
   * 把上一条留下的现场（甚至用户正在过的验证码页）冲掉。带凭据的动作尤其经不起重复。
   *
   * chain 内部给子号提交的 familyaccept 不受影响：action 不同，天然不冲突。
   */
  submit({ accountId, action, params = {} }) {
    if (!ACTIONS.includes(action)) throw new Error(`未知动作: ${action}`);
    /* shellunlock 的母号容器工作台注入已废（2026-12-07 母号容器废除）：
       池化后子号会话在池容器，工作台 keyed-by-master 会重建已废除的母号容器。
       池内 authuser 槽位问题是已知边界（AGENTS.md 记录在案），待池原生方案。 */
    const dup = [...this.jobs.values()].find(
      (j) => j.accountId === accountId && j.action === action && (j.state === 'queued' || j.state === 'running')
    );
    if (dup) {
      const err = new Error(`该账号已有相同的 ${action} 任务在${dup.state === 'running' ? '执行' : '排队'}中`);
      err.code = 'DUPLICATE_JOB';
      err.existingJobId = dup.id;
      throw err;
    }
    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      accountId,
      action,
      params,
      state: 'queued',
      createdAt: Date.now(),
      startedAt: 0,
      endedAt: 0,
      result: null,
      error: ''
    };
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.emit('job', job);
    this.pump();
    return job;
  }

  submitContainerBatch(parentId, action, ids) {
    const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CONTAINER_BATCH' });
    if (!['login', 'shellunlock'].includes(action)) throw invalid('容器仅支持登录或 Cloud Shell');
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) throw invalid('请明确选择至少一个子号');
    const accounts = new Map(listAccounts().map(a => [a.id, a]));
    if (accounts.get(parentId)?.role !== 'master') throw invalid('目标不是有效母号');
    const selected = [...new Set(ids)].map(id => accounts.get(id));
    if (selected.some(a => a?.role !== 'child' || a.parentId !== parentId)) throw invalid('选择包含不属于此母号的账号，未提交任何任务');
    const jobs = [], skipped = [];
    for (const a of selected) {
      if (a.screen?.state === 'dead') { skipped.push({ accountId: a.id, reason: '死号门禁' }); continue; }
      try { jobs.push(this.submit({ accountId: a.id, action, params: { containerParent: parentId } }).id); }
      catch (e) {
        if (e.code !== 'DUPLICATE_JOB') throw e;
        skipped.push({ accountId: a.id, reason: '同一任务已在队列中' });
      }
    }
    return { queued: jobs.length, jobs, skipped };
  }

  waitForOperator(job, parentId, message, page) {
    if (job.cancelRequested) return Promise.resolve('stopped');
    if (page.isClosed()) return Promise.resolve('closed');
    return new Promise(resolve => {
      const closed = () => finish('closed');
      // The official sign-in redirect starts an email recheck, not a login success.
      const arrival = () => {
        if (job.action !== 'login') return;
        try { if (new URL(page.url()).origin === 'https://myaccount.google.com') finish('done'); } catch { /* navigating */ }
      };
      const finish = answer => {
        if (!this.manualSteps.delete(job.id)) return;
        clearTimeout(timer);
        page.off('close', closed);
        if (job.action === 'login') page.off('load', arrival);
        delete job.manual;
        this.emit('job', job);
        resolve(answer);
      };
      const timer = setTimeout(() => finish('timeout'), 10 * 60_000);
      timer.unref?.();
      this.manualSteps.set(job.id, { parentId, accountId: job.accountId, finish });
      job.manual = { parentId, message };
      page.on('close', closed);
      if (job.action === 'login') page.on('load', arrival);
      this.emit('job', job);
      arrival(); // The redirect may have completed before registration.
    });
  }

  answerManual(parentId, jobId, answer) {
    const step = this.manualSteps.get(jobId);
    if (!step || step.parentId !== parentId || !['done', 'skip'].includes(answer)) return false;
    step.finish(answer);
    return true;
  }

  cancel(accountId) {
    this.cancelled.add(accountId);
    for (const step of this.manualSteps.values()) if (step.accountId === accountId) step.finish('stopped');
    this.queue = this.queue.filter((j) => j.accountId !== accountId);
    this.emit('jobs', this.jobList());
  }

  cancelArchivedJobs(ids) {
    if (!ids.length || !this.queue.length) return;
    const archived = new Set(listAccounts({ ids, includeDeleted: true, includeExternal: true })
      .filter(account => account.deleted || account.external).map(account => account.id));
    const pending = this.queue.filter(job => archived.has(job.accountId));
    if (!pending.length) return;
    this.queue = this.queue.filter(job => !archived.has(job.accountId));
    for (const job of pending) this.finishArchivedJob(job);
    this.emit('jobs', this.jobList());
  }

  finishArchivedJob(job) {
    job.state = 'cancelled';
    job.endedAt = Date.now();
    job.error = '账号已归档';
    this.advanceBatch(job);
    this.emit('job', job);
    return job;
  }

  // Advance when the last job of the current stage settles. Only successful, active accounts continue.
  advanceBatch(job) {
    const chain = job.params?.chain;
    if (!chain?.batch || !Array.isArray(chain.steps) || !Number.isInteger(chain.step)) return;
    const nextStep = chain.step + 1;
    const next = chain.steps[nextStep];
    if (!ACTIONS.includes(next)) return;
    const batchJobs = [...this.jobs.values()].filter(other => other.params?.chain?.batch === chain.batch);
    if (batchJobs.some(other => other.params.chain.step === nextStep)) return;
    const mates = batchJobs.filter(other => other.params.chain.step === chain.step);
    if (!mates.length || !mates.every(other => ['done', 'failed', 'review', 'cancelled'].includes(other.state))) return;

    let queued = 0;
    let stayed = 0;
    for (const mate of mates) {
      const fresh = mate.state === 'done' ? getAccount(mate.accountId) : null;
      if (!fresh || fresh.deleted || fresh.external) {
        stayed++;
        continue;
      }
      try {
        this.submit({
          accountId: mate.accountId, action: next,
          /* ...chain 透传链上附带的旗标（如 gcpAuto）；gcpAuto 时 gcpunlock 步
             带 auto 走短信代发（2026-12-16 导入流水线可配置化） */
          params: {
            chain: { ...chain, step: nextStep }, chainedFrom: mate.action,
            ...(next === 'gcpunlock' && chain.gcpAuto ? { auto: true } : {})
          }
        });
        queued++;
      } catch (error) {
        if (error?.code === 'DUPLICATE_JOB') logger.dim(`[${mate.accountId}] 批量链路 ${next} 已在队列（外力提交），本号自然续跑`);
        else logger.warn(`批量链路 ${chain.batch} 入队 ${next} 失败: ${String(error?.message || error).slice(0, 120)}`);
      }
    }
    logger.info(`批量链路 ${chain.batch}：阶段 ${nextStep + 1}/${chain.steps.length}「${next}」齐推 ${queued} 个${stayed ? `，${stayed} 个未过本阶段留在原地` : ''}`);
  }

  /* 待扫码 QR 队列：每产一张 QR 推一条（同号去重后置于队尾=最新生产顺序）。 */
  qrPush(accountId) {
    this.qrQueue = this.qrQueue.filter((e) => e.accountId !== accountId);
    this.qrQueue.push({ accountId, at: Date.now() });
    if (this.qrQueue.length > 200) this.qrQueue.shift();
    this.emit('jobs', this.jobList());
  }

  /** 队列视图：只保留仍在 manual_qr/manual_checking 的条目（懒清理），附最新 shell 状态供扫码台渲染。 */
  qrQueueList() {
    const keep = [];
    const out = [];
    for (const e of this.qrQueue) {
      const acc = getAccount(e.accountId);
      const sh = acc?.agy?.shell || {};
      if (!['manual_qr', 'manual_checking', 'unlocking'].includes(sh.state)) continue;
      keep.push(e);
      out.push({ accountId: e.accountId, at: e.at, email: acc?.email || '', shell: sh });
    }
    this.qrQueue = keep;
    return out;
  }

  /* QR 挑战 tab 治理（2026-12-14）：进程重启/异常路径把 challenge/iap tab 留在窗口里
     永不关闭，「换一张」和重跑越攒越多。
     - births=每 context 的 page 出生时间（WeakMap；无记录=监听器挂上前的存量页→按老页处理）
     - 清扫规则：挑战 URL ∧ 非 owns ∧ (无出生记录 或 出生>30s 宽限——保护并发 job 认领前夜) */
  trackChallengeBirths(context) {
    if (!context || context.__qrBirth) return;
    context.__qrBirth = new WeakMap();
    context.on('page', (p) => { try { context.__qrBirth.set(p, Date.now()); } catch { /* 忽略 */ } });
  }
  claimChallenge(context, page, accountId) {
    if (!page || page.isClosed() || !accountId || this.qrChallengeTabs.has(page)) {
      throw Object.assign(new Error('验证页已关闭或已有归属，已停止读取'), {code:'QR_TAB_CONFLICT'});
    }
    this.trackChallengeBirths(context);
    this.qrChallengeTabs.set(page, accountId);
    page.once('close', () => this.qrChallengeTabs.delete(page));
  }
  async closeOwnedChallenge(page, accountId) {
    if (!accountId || this.qrChallengeTabs.get(page) !== accountId) return;
    if (!page.isClosed()) await page.close().catch(() => {});
    // 关页失败仍保留归属，避免被其他任务接管。
    if (page.isClosed()) this.qrChallengeTabs.delete(page);
  }
  async sweepStaleChallengeTabs(context, { keep = [], preExisting = null, openers = null } = {}) {
    try {
      this.trackChallengeBirths(context);
      const born = context.__qrBirth;
      const keepSet = new Set(keep);
      const openSet = openers?.length ? new Set(openers) : null;
      const hit = async () => {
        const out = [];
        for (const p of context.pages()) {
          if (p.isClosed() || keepSet.has(p)) continue;
          if (!/challenge\/iap|uplevelingstep/.test(p.url() || '')) continue;
          if (this.qrChallengeTabs.has(p)) continue;
          const b = born.get(p);
          /* 三判据任一命中即收：①出生>30s或无记录的重启孤儿 ②点击前快照里的无主页
             （preExisting=换码前已存在，绝非本次 Verify 产物）③opener 血缘=我们的
             gate/挑战页亲手开出的多开页（无视年龄——换码双开事故专收） */
          if (!b || Date.now() - b > 30_000 || (preExisting && preExisting.has(p))) { out.push(p); continue; }
          if (openSet) {
            const op = await p.opener().catch(() => null);
            if (op && openSet.has(op)) out.push(p);
          }
        }
        return out;
      };
      if (!(await hit()).length) return;
      /* 二次确认：并发 job 可能刚点 Verify 开出 tab 尚未认领——等一拍再判 */
      await sleep(1800);
      const stale = await hit();
      for (const p of stale) {
        if (!this.qrChallengeTabs.has(p)) await p.close().catch(() => {});
      }
      if (stale.length) logger.dim(`  清扫遗留 QR 挑战 tab ×${stale.length}`);
    } catch { /* 清扫失败不阻塞主流程 */ }
  }

  pump() {
    const max = Math.max(1, Number(config.maxConcurrentInstances || 3));
    const parMax = Math.max(1, Number(config.parallelConcurrency || 8));
    if (!this.queue.length) return;
    // Resolve at dispatch, not submission: a child can be released/reparented while queued.
    const accounts = new Map(listAccounts().map(a => [a.id, a]));
    /* 串行键（2026-12-07 池化补）：池子号无论有没有母号归属都按池容器串行——
       同池两个子号并发登录会互踩会话槽位。sessionKeyOf 自身已池路由，判定键即可。 */
    const containerOf = (j) => {
      /* childenv/containerscan 的 container:<accountId> 键覆写已废（2026-12-07 池化）：
         扫描现在开的是池窗，必须按池键串行——否则扫描与登录同池互踩。
         childenv 已退役（直接返回废止说明），统一走 sessionKeyOf。 */
      const a = accounts.get(j.accountId);
      if (!a) return '';
      if (a.parentId || a.poolContainerId) return sessionKeyOf(a);
      /* 未分配子号兜底串行（2026-12-07 惰性入池）：正常路径在提交前已预分配，
         万一漏网（异常/直接调 submit）也绝不并发互踩——全部未分配子号共享一个键串行，
         宁可保守不可撞窗。母号一窗一号无容器关系，不在此列。 */
      if (a.role !== 'master') return 'pool:unassigned';
      return '';
    };
    while (this.queue.length) {
      const idx = this.queue.findIndex((j) => {
        if (this.busy.has(j.accountId)) return false;
        if (PARALLEL_ACTIONS.has(j.action)) return this.activeParallel < parMax;
        if (this.active >= max) return false;
        return !this.busyContainers.has(containerOf(j));
      });
      if (idx === -1) break;
      const [job] = this.queue.splice(idx, 1);
      const isPar = PARALLEL_ACTIONS.has(job.action);
      const container = isPar ? '' : containerOf(job);
      if (container) this.busyContainers.add(container);
      this.busy.add(job.accountId);
      if (isPar) { this.activeParallel++; job.slot = 'par'; } else { this.active++; job.slot = 'normal'; }
      this.execute(job)
        .catch((e) => logger.error(`job ${job.id} 未捕获异常: ${e.message}`))
        .finally(async () => {
          // 批量子号登录收尾自动对账：当本容器队列里最后一条 login 任务跑完时，
          // 用 ListAccounts 协议统一扫一遍容器内全部 Google 账号的 Cookie 有效状态，
          // 自动救回卡在引导页但实际已登录成功的账号，并标记被撤销掉登录的账号！
          if (container && container.startsWith('container:') && job.action === 'login') {
            const masterId = container.slice('container:'.length);
            const hasMoreContainerLogin = this.queue.some((q) => {
              const qAcc = getAccount(q.accountId);
              return q.action === 'login' && qAcc?.parentId === masterId;
            });
            if (!hasMoreContainerLogin) {
              await this.reconcileContainerSessions(masterId).catch((e) => {
                logger.dim(`[容器对账] ${masterId} 协议对账异常: ${String(e?.message || e).slice(0, 100)}`);
              });
            }
          }
          if (job.slot === 'par') this.activeParallel--;
          else if (job.slot === 'normal') this.active--;
          this.busy.delete(job.accountId);
          if (container) this.busyContainers.delete(container);
          this.cancelled.delete(job.accountId);
          this.emit('jobs', this.jobList());
          this.pump();
        });
    }
  }

  /* QR 人工等待期不占槽：任务进 manual_qr 后释放并发配额（par/normal 皆放），
     只留 busy（同账号去重）与容器锁（会话仍占用）。放出不收回——扫到码后的
     收尾是秒级有界工作，短暂超出配额上限无害，比挂起-恢复简单且无竞态。 */
  releaseSlot(accountId) {
    const job = [...this.jobs.values()].find(
      (j) => j.accountId === accountId && j.state === 'running' && j.slot
    );
    if (!job) return;
    if (job.slot === 'par') this.activeParallel--;
    else this.active--;
    job.slot = null;
    this.pump();
  }

  async execute(job) {
    const account = getAccount(job.accountId);
    if (account?.deleted || account?.external) return this.finishArchivedJob(job);
    job.state = 'running';
    job.startedAt = Date.now();
    this.emit('job', job);

    if (!account) {
      job.state = 'failed';
      job.error = '账号不存在';
      job.endedAt = Date.now();
      this.emit('job', job);
      return job;
    }

    try {
      const result = await this.handle(job.action, account, job);
      job.result = result;
      const payment = job.action === 'payments' ? result : job.action === 'chain'
        ? result?.steps?.find(step => step.step === 'payments') : null;
      if (job.action === 'chain' && payment?.ok === false) {
        // 其他步骤成功不能掩盖付款资料待核对或失败。
        result.ok = false;
        result.detail = `付款资料 · ${payment.detail}（${result.detail}）`;
      }
      const review = (['login', 'verify'].includes(job.action) && result?.state === 'session_unconfirmed') ||
        ['payment_review','need_reauth','unconfirmed','ambiguous','unexpected_page'].includes(payment?.state);
      /* QR 人工链路不是失败（2026-12-14 用户裁决）：manual_qr/manual_checking/manual_confirmed
         是「等人工/等复核」的进行中态——归 review（待核对），failed 只留给终局判负
         （qr_failed/disabled/3 次换新耗尽）。否则任务刚确认扫码就显示失败。 */
      const qrManual = ['manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_unverified'].includes(result?.state);
      job.state = result?.ok ? 'done' : review || qrManual ? 'review' : 'failed';
      job.error = job.state === 'failed' ? result?.detail || '' : '';
    } catch (e) {
      job.state = 'failed';
      job.error = e.message;
      logger.error(`[${account.email}] ${job.action} 异常: ${e.message}`);
      // 工作台出错的是这项任务，不是账号登录态；共享窗的默认页也可能属于另一个子号。
      const workbench = usesContainerWorkbench(job.action, account, job);
      if (!workbench) await setStatus(account.id, 'error', e.message.slice(0, 300));
      await addHistory(account.id, { action: job.action, ok: false, detail: e.message.slice(0, 300) });
      const sharedAuth = account.parentId && ['login','verify'].includes(job.action);
      const s = workbench || sharedAuth ? null : getSession(this.resolveSessionTarget(account).key);
      // 只有活着的实例才值得截图/存 DOM：对着死 page 操作只会再抛一次 closed
      if (s && isSessionAlive(s)) {
        await shot(s.page, account, `${job.action}-error`).catch(() => {});
        await dumpDom(s.page, account, `${job.action}-error`).catch(() => {});
      }
    } finally {
      job.endedAt = Date.now();
      /* autoClean（周期探测带的钩子，server.js autoProbeSweep 排入）：
         任务跑完按死号统一口径重查账号——命中即自动删除。
         母号永不自动删（删母号会孤儿整组子号）。 */
      if (job.params?.autoClean) {
        try {
          /* familyremove 任务的死号是踢出目标子号（job 本体是母号）——
             members[].childId/email 解析成账号一起进死号判定 */
          const ids = new Set([job.accountId]);
          for (const m of job.params?.members || []) {
            if (m?.childId) ids.add(m.childId);
            else if (m?.email) {
              const c = listAccounts().find((a) => a.role !== 'master' && sameGoogleAccount(a.email, m.email));
              if (c) ids.add(c.id);
            }
          }
          for (const id of ids) {
            const fresh = getAccount(id);
            const reason = deadReasonOf(fresh);
            if (!fresh || fresh.deleted || fresh.external || fresh.role === 'master' || !reason) continue;
            /* 死子号仍在母号家庭组内：非 familyremove 任务触发的先排踢出
               （防删系统账号留 Google 家庭幽灵成员）；familyremove 任务本身
               的成员已被踢出——直接删终结。 */
            if (fresh.parentId && getAccount(fresh.parentId) && job.action !== 'familyremove') {
              try {
                this.submit({
                  accountId: fresh.parentId, action: 'familyremove',
                  params: { members: [{ email: fresh.email, childId: fresh.id, name: fresh.label || '' }], auto: true, autoClean: true }
                });
                logger.info(`自动清理死号: ${fresh.email}（${reason}）→ 排入母号 ${getAccount(fresh.parentId)?.email} 踢出家庭`);
              } catch { /* 该母号已有踢出任务在跑 */ }
              continue;
            }
            /* 独立号有自己的 Roxy 环境——真删前连带清窗（子号走池窗不可动） */
            if (fresh.role !== 'child') {
              await destroyAccountEnvs(fresh).catch((e) => logger.dim(`清窗失败（不阻断删号）: ${String(e?.message || e).slice(0, 100)}`));
            }
            const removed = await removeAccountsEx([fresh.id], { skipArchived: true });
            if (removed.removed) logger.info(`自动清理死号: ${fresh.email}（${reason}）· 触发任务 ${job.action}`);
          }
        } catch (e) {
          logger.warn(`自动清理判定异常: ${String(e.message || e).slice(0, 120)}`);
        }
      }
      /* 任务接力链（2026-12-14 导入连动）：params.then=['agauth','gcpunlock'] ——
         本任务 done 才把下一棒入队并捎上剩余链；failed/review 一律断链。
         下一棒已在队列时把剩余链并入它的 params.then，链不因此断掉。 */
      if (job.state === 'done' && Array.isArray(job.params?.then) && job.params.then.length) {
        const [next, ...rest] = job.params.then.filter((a) => ACTIONS.includes(a));
        const fresh = getAccount(job.accountId);
        if (next && fresh && !fresh.deleted && !fresh.external) {
          try {
            this.submit({ accountId: job.accountId, action: next, params: { then: rest, chainedFrom: job.action } });
            logger.info(`[${account.email}] 链路接力: ${job.action} → ${next}${rest.length ? `（后续 ${rest.join('→')}）` : ''}`);
          } catch (e) {
            if (e.code === 'DUPLICATE_JOB') {
              const exist = this.jobs.get(e.existingJobId);
              if (exist) {
                const merged = [...(exist.params?.then || [])];
                for (const a of rest) if (!merged.includes(a)) merged.push(a);
                exist.params = { ...(exist.params || {}), then: merged };
                logger.dim(`[${account.email}] 链路接力: ${next} 已在队列，剩余链并入其后`);
              }
            } else {
              logger.warn(`[${account.email}] 链路接力 ${next} 入队失败: ${String(e?.message || e).slice(0, 120)}`);
            }
          }
        }
      }
      this.advanceBatch(job);
      /* QR 流程收口（2026-12-14，双闸）：
         ① 任务判负/异常但 shell 仍挂 manual_qr/manual_checking——早期 return、
            页面崩死、重启残留都走不到 finishFailed → 扫码台会一直挂「待扫描」幽灵卡。
            归一 qr_failed + 清截图，让卡片立刻死掉；
         ② result.state=manual_confirmed → 补交 gcpunlock 做探测复核——confirmScanned
            内部的自提交被 DUPLICATE_JOB 吞掉（当时本 job 还在 running），
            兜底复核轮的 confirmed 因此永远等不到复核（实证缺陷）。 */
      try {
        const accNow = getAccount(job.accountId);
        const shNow = accNow?.agy?.shell || {};
        if (job.state === 'failed' && ['manual_qr', 'manual_checking', 'unlocking'].includes(shNow.state)) {
          await this.markShellState(accNow, 'qr_failed', `任务 ${job.action} 已结束，扫码流程终止`, 'auto').catch(() => {});
          await qrSessionResolve(job.accountId, { result: 'failed', detail: `任务 ${job.action} 已结束，扫码流程终止` }).catch(() => {});
          const fsm = await import('node:fs');
          fsm.unlink(`${process.cwd()}/data/qr/${job.accountId}.png`, () => {});
        }
        if (job.result?.state === 'manual_confirmed') {
          try {
            this.submit({ accountId: job.accountId, action: 'gcpunlock', params: { chainedFrom: job.action } });
            logger.info(`[${account.email}] 扫码结果待核实，已提交复核`);
          } catch (e) {
            if (e?.code !== 'DUPLICATE_JOB') logger.warn(`[${account.email}] 复核接力失败: ${String(e?.message || e).slice(0, 120)}`);
          }
        }
      } catch { /* 收口失败不遮蔽原任务结果 */ }
      this.emit('job', job);
      this.emit('accounts', listAccounts());
    }
    return job;
  }

  /**
   * 复用已有实例，没有就新开；返回是否本次新开。
   *
   * 代理策略按动作分级（src/proxy-policy.js）：
   * - **新开**实例时把 `requireProxy` 传下去，是否拒绝启动发生在起进程之前（browser.js → proxy-plan.js）；
   *   默认配置（`requireForLogin:false`）下无代理账号不拒绝，只走直连并打警告。
   * - **复用**实例时先过一遍 `shouldRebuildForProxy()`：默认**不关窗**，
   *   现有实例是直连建立的（`proxyPlan.direct === true`）而本次动作要求代理时，
   *   只打一行 `logger.warn` 说明「本次不会走代理」。
   *   想恢复「关窗按代理重建」的老行为，把 `config.proxy.rebuildOnDirectForLogin` 设为 true。
   *
   * 不重建是因为主路径就是开真实 Chrome 点按钮填表单：关掉已开窗口重开（闪一下、页面丢失）
   * 比复用直连窗口更打扰。attach 接管的外部实例、proxyPlan 未知的老 session 一律不重建。
   *
   * @param {object} account
   * @param {string} action runner 动作名，决定代理策略（'login' 必检 / 'probe' 放行）
   */
  async ensureSession(account, action = '', { publishLaunching = false } = {}) {
    /* 无池子号自动入池（2026-12-07 母号容器废除，用户裁决）：子号/独立号必须活在池容器里。
       漏网场景（迁移前存量/导入异常/手动出池）在这里兜底——ensureSession 是浏览器动作的唯一咽喉。
       母号永不入池（一窗一号）。 */
    if (account.role !== 'master' && !account.poolContainerId) {
      try {
        const { assignChildToPool } = await import('./pool.js');
        const r = await assignChildToPool(account.id);
        if (r.ok) {
          logger.info(`[${account.email}] 无池归属，已自动入池 ${r.poolName}`);
          account = { ...account, poolContainerId: r.poolId };
        } else {
          logger.warn(`[${account.email}] 自动入池失败（按独立窗继续）: ${r.detail}`);
        }
      } catch (e) {
        logger.warn(`[${account.email}] 自动入池异常（按独立窗继续）: ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    const target = this.resolveSessionTarget(account);
    const existing = getSession(target.key);

    // ① 复用之前先判活。浏览器退出（`sidecar edge 退出 code=0`）之后 liveSessions 里
    //    仍留着那个 session 对象，不看死活就复用的话，后面每一步都是对着死对象操作：
    //    截图/导航报 "Target page, context or browser has been closed"，
    //    「启动」则连报错都没有（job=done 但没窗口）。这是同一个 bug 的根。
    if (existing && !isSessionAlive(existing)) {
      logger.warn(`[${account.email}] 现有实例已失效（浏览器已退出），重新启动`);
      try {
        await closeSession(this.resolveSessionTarget(account).key);
      } catch (e) {
        // 死对象上 close() 可能就抛 Target closed：收尸失败绝不能挡住重开
        logger.dim(`[${account.email}] 清理失效实例出错（已忽略）: ${String(e?.message || e).split('\n')[0].slice(0, 160)}`);
      }
      // closeSession 正常会删表项；异常路径上兜底再删一次，别让死对象留在表里
      liveSessions.delete(target.key);
    } else if (existing) {
      const verdict = shouldRebuildForProxy(action, existing, config);
      if (!verdict.rebuild) {
        // 默认路径：保留窗口。会被降级成直连时抬到 warn，其余只留 dim 痕迹
        if (verdict.warn) {
          logger.warn(`[${account.email}] ${verdict.reason}`);
        } else {
          logger.dim(`[${account.email}] 复用现有实例（kind=${existing.kind || '?'}${target.container ? ' 容器' : ''}）：${verdict.reason}`);
        }
        // 若现有实例启动时加了 --disable-extensions，而当前动作是 shellunlock，
        // 必须关闭后以启用扩展模式重建，确保环境扩展正常运行。
        if (action === 'shellunlock' && (existing.kind === 'roxy' || existing.kind === 'ads') && existing.noExt) {
          logger.warn(`[${account.email}] 现有实例启动时禁用了扩展，shellunlock 需要启用扩展，关闭后按启用扩展重建`);
          if (target.container) {
            await saveStorageState(target.owner, existing.context, { name: `${target.owner.email}.children` }).catch(() => {});
          }
          await closeSession(target.key);
        } else {
          return { session: existing, opened: false };
        }
      } else {
        logger.warn(`[${account.email}] 现有实例是直连建立的，${action} 要求代理，关闭后按代理重建（${verdict.reason}）`);
        await closeSession(target.key);
      }
      // 两条重建路径都落到下面的「新开」分支：openProfile 带 requireProxy 起新实例
    }

    const policy = proxyPolicyFor(action, config);
    logger.dim(`[${account.email}] ${describePolicy(action, config)}`);
    if (publishLaunching && !target.container) await setStatus(account.id, 'launching', '正在启动实例');
    // 非容器的 login 族动作新开窗时禁扩展；子号容器与 shellunlock 始终启用扩展
    const disableExtensions = !target.container && /login/i.test(action);
    const session = await openProfile(account, {
      requireProxy: policy.requireProxy,
      disableExtensions,
      forceEnableExtensions: action === 'shellunlock',
      sessionKey: target.key,
      // 容器：母号容器 dirId 存 childrenProfileId；池容器 dirId 预置在池伪账号 adsProfileId
      ...(target.container ? { profileOwner: target.owner, profileField: target.pool ? 'adsProfileId' : 'childrenProfileId' } : {})
    });
    if (target.container) logger.dim(`[${account.email}] 子号容器窗就绪（owner=${target.owner.email}）`);
    // opened:true 对重建路径同样成立：调用方的 finally 会据此关窗，语义必须一致
    return { session, opened: true };
  }

  shouldKeepOpen(result) {
    if (!result) return false;
    if (result.keepOpen) return true;
    if (result.ok) return false;
    return Boolean(config.keepBrowserOpenOnError);
  }

  /** 失败后是否保留窗口：无头模式下保留毫无意义，还会占住 profile 锁 */
  keepOnError() {
    return Boolean(config.keepBrowserOpenOnError) && !config.headless;
  }

  /**
   * 会话目标解析（子号容器模型）：子号不拥有自己的窗口，
   * 它活在母号的容器窗里——liveSessions 键 = `container:<parentId>`，
   * 窗口环境/代理/指纹归属 = 母号。母号/独立号目标即自身。
   */
  resolveSessionTarget(account) {
    const key = sessionKeyOf(account);
    /* 池容器分支（2026-12-07 池化）：poolContainerId 在身的子号，会话目标是池容器——
       owner 不是母号而是池伪账号（自带 dirId/proxy/fpSeed）。
       母号归属仅剩组织意义（家庭邀请/移除的对象）。 */
    if (key.startsWith('pool:')) {
      const pool = getPoolContainer(key.slice('pool:'.length));
      if (pool) return { key, owner: poolPseudoAccount(pool), container: true, pool: true };
      logger.warn(`[${account.email}] poolContainerId=${key.slice(5)} 池记录缺失，回落独立窗口`);
      return { key: account.id, owner: account, container: false };
    }
    /* 母号容器分支已废（2026-12-07 用户裁决）：key 只有 pool:<id> 与 account.id 两种形态 */
    return { key: account.id, owner: account, container: false };
  }

  async handle(action, account, job) {
    const parent = job?.params?.containerParent;
    if (parent !== undefined && (!['login','shellunlock'].includes(action) || account.role !== 'child' ||
        account.parentId !== parent || getAccount(parent)?.role !== 'master')) {
      return { ok: false, detail: '子号归属或操作已改变，未打开窗口' };
    }
    // 死号门禁：screen.state==='dead' 或手动标记 status==='dead' 均禁止执行凭据/登录依赖动作。
    // precheck 不在门禁里（允许复检翻案），也可通过「解除死号」恢复；只读动作照常。
    if (DEAD_GATE.has(action) && (account.screen?.state === 'dead' || account.status === 'dead')) {
      const reason = account.screen?.reason || 'manual';
      const detail = `死号：已标记死号（${reason}），禁止执行 ${action}`;
      logger.warn(`[${account.email}] ${detail}`);
      await addHistory(account.id, { action, ok: false, detail });
      return { ok: false, detail, dead: true };
    }
    if (usesContainerWorkbench(action, account, job)) return this.doContainerWorkbench(account, job);
    switch (action) {
      case 'launch':
        return this.doLaunch(account);
      case 'close':
        return this.doClose(account);
      case 'verify':
        return this.doVerify(account);
      case 'qrdowngrade':
        return this.doQrDowngrade(account);
      case 'login':
        return this.doLogin(account);
      case 'watchlogin':
        return this.doWatchLogin(account, job);
      case 'family':
        return this.doFamily(account, job);
      case 'familyremove':
        return this.doFamilyRemove(account, job);
      case 'familyaccept':
        return this.doFamilyAccept(account, job);
      case 'familysetup':
        return this.doFamilySetup(account);
      case 'familycancel':
        return this.doFamilyCancel(account, job);
      case 'familysync':
        return this.doFamilySync(account, job);
      case 'payments':
        return this.doPayments(account, job);
      case 'probe':
        return this.doProbe(account);
      case 'warmup':
        return this.doWarmup(account);
      case 'chain':
        return this.doChain(account, job);
      case 'agauth':
        return this.doAgAuth(account);
      case 'agprobe':
        return this.doAgProbe(account);
      case 'agyquota':
        return this.doAgQuota(account);
      case 'gcpunlock':
        return this.doGcpUnlock(account, job?.params || {});
      case 'cloudcheck':
        return this.doCloudCheck(account);
      case 'shellunlock':
        return this.doShellUnlock(account);
      case 'childenv':
        /* 母号子号容器已废（2026-12-07 用户裁决）：子号会话全在池容器，母号不再关联任何子号容器 */
        return { ok: false, detail: '母号子号容器已废除——子号会话全部迁移到池容器集群，此动作已退役' };
      case 'containerscan':
        return this.doContainerScan(account);
      case 'precheck':
        return this.doPrecheck(account, job);
      default:
        throw new Error(`未知动作 ${action}`);
    }
  }

  /* --------------------------- 动作实现 --------------------------- */

  async doContainerWorkbench(account, job) {
    // 等待/开窗进度显示在任务上；只有复核成功的登录才更新账号登录状态。
    const { session, opened } = await this.ensureSession(account, job.action, { publishLaunching: false });
    if (job.cancelRequested) {
      return { ok: false, detail: '操作已停止', keepOpen: true };
    }
    /* 容器归属检查（池感知）：母号容器要求 profileOwner=母号；池容器 profileOwner=池伪账号
       （id='pool:<poolId>'），匹配 sessionKeyOf 即可——sessionKey 一致性本身已是归属证明。 */
    const ownerOk = String(session.sessionKey || '').startsWith('pool:')
      ? session.profileOwner?.poolContainer === true
      : session.profileOwner?.id === account.parentId;
    if (!ownerOk || session.sessionKey !== sessionKeyOf(account) || session.kind === 'attach') {
      return { ok: false, detail: '不是本账号归属的独立子号容器，未操作窗口' };
    }
    const result = await runContainerStep({ action: job.action, email: account.email, context: session.context,
      log: (m) => logger.dim(`[${account.email}] ${m}`),
      confirm: (message, page) => this.waitForOperator(job, account.parentId, message, page) });
    if (job.cancelRequested) return { ok: false, detail: '操作已停止' };
    const current = getAccount(account.id);
    if (!current || current.parentId !== account.parentId) return { ok: false, detail: '子号归属已改变，不写入原容器的结果' };
    if (result.ok && job.action === 'login') {
      /* storageState 按容器归属命名：母号容器=<master>.children，池容器=<pool-N>.children
         （session.profileOwner 池伪账号 email 即池名——天然分流，2026-12-07 池化） */
      const ownerEmail = session.profileOwner?.email || getAccount(account.parentId)?.email;
      if (ownerEmail) await saveStorageState(account, session.context, { name: `${ownerEmail}.children` });
      await markScreenFromLogin(account, result);
      await patchAccount(account.id, { status: 'logged_in', statusDetail: result.detail, lastLoginAt: Date.now(), lastCheckAt: Date.now() });
      await bumpStat(account.id, 'loginOk');
    } else if (job.action === 'shellunlock' && (result.ok || result.state === 'bound_phone' || result.state === 'disabled')) {
      await this.markShellState(account, result.state, result.detail, result.source || 'auto');
    }
    await addHistory(account.id, { action: job.action, ok: result.ok, detail: result.detail });
    return result;
  }

  /** 工作页：复用容器会话时开新 tab 干活——容器窗是多号工作台，
   *  现有 tab（可能正挂着别的子号页面）不能被导航抢走。
   *  fresh=false 或非容器会话一律返回 session.page；新开失败同样退回它。 */
  async workPage(session, fresh) {
    if (!fresh || !session?.profileOwner || !session?.context) return session.page;
    return session.context.newPage().catch(() => session.page);
  }

  async doLaunch(account) {
    const { session, opened } = await this.ensureSession(account, 'launch', { publishLaunching: true });
    // 复用路径必须置前：用户点「启动」看不到任何窗口 = 以为没反应（这次抱怨的第二个病灶）
    if (!opened) {
      const ok = await focusSession(session.sessionKey || account.id).catch(() => false);
      logger.dim(`[${account.email}] 复用已有实例，已尝试置前(${ok ? '成功' : '失败'})`);
    }
    await setStatus(account.id, 'running', `实例运行中 (${session.kind})`);
    return {
      ok: true,
      keepOpen: true,
      detail: opened ? `实例已启动 (${session.kind})` : '实例原本就在运行，已置前'
    };
  }

  async doClose(account) {
    const closed = await closeSession(this.resolveSessionTarget(account).key);
    if (account.status === 'running' || account.status === 'launching') {
      await setStatus(account.id, 'pending', '实例已关闭');
    }
    return { ok: true, detail: closed ? '实例已关闭' : '没有运行中的实例' };
  }

  /**
   * 协议级容器多账号会话对账（对应 UI 点击右上角头像下拉列表）：
   * 调 Google ListAccounts 协议一次拉出容器内全部账号及各自 Cookie 有效位（valid=true 在线 / valid=false 会话失效被撤），
   * 与当前母号下的子号列表逐一比对：
   *   1) Cookie 有效的子号 → 自动修正为 logged_in（含把此前因未跳过引导页误判失败/非手动死号的子号救回！）
   *   2) 在列表中但 valid=false（掉登录/AT被撤） → 标记为 logged_out 提示重登
   *   3) 不在列表中但本地曾标为 logged_in → 修正为 logged_out
   */
  async reconcileContainerSessions(masterId, { session = null, protoResult = null, forceFresh = false } = {}) {
    const master = getAccount(masterId);
    if (!master) return null;
    const sess = session || getSession(`container:${masterId}`);
    if (!sess || !isSessionAlive(sess)) return null;

    let proto = protoResult;
    if (!proto) {
      const cached = sess._lastListAccounts;
      if (!forceFresh && cached && Date.now() - cached.at < 4000 && cached.proto?.ok) {
        proto = cached.proto;
      } else {
        proto = await listBrowserAccountsProto(sess.context, { allowNewTab: true }).catch(() => null);
        if (proto?.ok) sess._lastListAccounts = { at: Date.now(), proto };
      }
    }
    if (!proto?.ok) return null;

    const excluded = [
      ...(Array.isArray(master.removedChildren) ? master.removedChildren : []),
      ...(Array.isArray(master.familyKicks) ? master.familyKicks.map((k) => k?.email).filter(Boolean) : [])
    ];
    const isExcluded = (em) => excluded.some((x) => x && sameGoogleAccount(x, em));
    const validJarEmails = proto.accounts.filter((a) => a.valid && !isExcluded(a.email)).map((a) => a.email);
    await patchAccount(master.id, { containerJar: validJarEmails });

    const children = listAccounts().filter((a) => a.role === 'child' && a.parentId === master.id);
    const now = Date.now();
    let validCount = 0;
    let expiredCount = 0;
    let rescuedCount = 0;

    for (const child of children) {
      const hit = proto.accounts.find((a) => sameGoogleAccount(a.email, child.email));
      const isManualDead = child.screen?.state === 'dead' && child.screen?.reason === 'manual';
      if (hit && hit.valid) {
        validCount++;
        if (isManualDead) continue; // 尊重人工手动标死
        const wasNotLoggedIn = child.status !== 'logged_in' || child.screen?.state === 'dead';
        if (wasNotLoggedIn) rescuedCount++;
        const nextScreen =
          child.screen?.state === 'ok'
            ? child.screen
            : {
                state: 'ok',
                reason: 'list_accounts_valid',
                detail: `会话列表协议确认 Cookie 有效 (authuser=${hit.authuser})`,
                checkedAt: now
              };
        await patchAccount(child.id, {
          status: 'logged_in',
          statusDetail: `Cookie 有效 · authuser=${hit.authuser}${wasNotLoggedIn ? '（协议对账确认）' : ''}`,
          statusAt: now,
          lastLoginAt: child.lastLoginAt || now,
          lastCheckAt: now,
          screen: nextScreen
        });
      } else if (hit && !hit.valid) {
        expiredCount++;
        if (isManualDead) continue;
        await patchAccount(child.id, {
          status: 'logged_out',
          statusDetail: '登录态已失效/被撤销（Session expired，需重新登录）',
          statusAt: now,
          lastCheckAt: now
        });
      } else if (!hit && child.status === 'logged_in' && !isManualDead) {
        expiredCount++;
        await patchAccount(child.id, {
          status: 'logged_out',
          statusDetail: '容器会话列表中未找到该账号（未登录或已退出）',
          statusAt: now,
          lastCheckAt: now
        });
      }
    }

    if (validCount > 0) {
      await saveStorageState(master, sess.context, { name: `${master.email}.children` }).catch(() => {});
    }
    logger.info(
      `[${master.email}] 容器会话列表协议对账：Cookie有效 ${validCount}/${children.length} 个` +
        (expiredCount ? ` · 掉登录/失效 ${expiredCount} 个` : '') +
        (rescuedCount ? ` · 自动修正已登录 ${rescuedCount} 个` : '')
    );
    this.emit('accounts', listAccounts());
    return { ok: true, validCount, expiredCount, rescuedCount, accounts: proto.accounts };
  }

  async doVerify(account) {
    const target = this.resolveSessionTarget(account);
    if (account.parentId && !target.container) return unconfirmedSession('wrong_container');
    const { session, opened } = await this.ensureSession(account, 'verify', { publishLaunching: !target.container });
    try {
      if (target.container) {
        if (!ownsChildSession(session, target)) return unconfirmedSession('wrong_container');
        // 优先走 ListAccounts 协议一次核对容器会话列表（区分 Cookie 有效 vs 掉登录失效）；
        // 合成单测夹具（无真实 evaluate）自动回落 verifyContainerAccount，保持单测 100% 兼容。
        const cached = session._lastListAccounts;
        const proto =
          cached && Date.now() - cached.at < 4000 && cached.proto?.ok
            ? cached.proto
            : await listBrowserAccountsProto(session.context, { allowNewTab: true }).catch(() => null);
        if (proto?.ok) {
          session._lastListAccounts = { at: Date.now(), proto };
          await this.reconcileContainerSessions(target.owner.id, { session, protoResult: proto });
          const current = getAccount(account.id);
          if (current?.parentId !== target.owner.id || current.email !== account.email) return unconfirmedSession('wrong_container');
          const hit = proto.accounts.find((a) => sameGoogleAccount(a.email, account.email));
          const ok = Boolean(hit && hit.valid);
          const detail = hit
            ? hit.valid
              ? `协议核对：Cookie 有效 (authuser=${hit.authuser})`
              : '协议核对：登录态已失效/被撤销（Session expired）'
            : '协议核对：容器会话列表中无此账号（未登录）';
          const state = ok ? 'logged_in' : 'logged_out';
          await addHistory(account.id, { action: 'verify', ok, state, detail });
          return { ok, state, authuser: hit?.authuser ?? null, detail };
        }

        const proof = await verifyContainerAccount(session.context, account.email);
        const current = getAccount(account.id);
        if (current?.parentId !== target.owner.id || current.email !== account.email) return unconfirmedSession('wrong_container');
        const at = Date.now();
        // A check is not a new login or a re-screen. Keep history, counters and dead gate intact.
        await patchAccount(account.id, { lastCheckAt: at, ...(current.screen?.state === 'dead' ? {} :
          { status: proof.ok ? 'logged_in' : 'session_unconfirmed', statusDetail: proof.detail, statusAt: at }) });
        await addHistory(account.id, { action: 'verify', ok: proof.ok, state: proof.state, detail: proof.detail });
        return proof;
      }
      const probe = await probeLogin(session.page, session.context, { navigate: true });
      if (probe.loggedIn) {
        const same = !probe.email || sameGoogleAccount(probe.email, account.email);
        await patchAccount(account.id, {
          status: same ? 'logged_in' : 'error',
          statusDetail: same ? `会话有效 (cookie ${probe.cookies})` : `会话属于 ${probe.email}`,
          lastCheckAt: Date.now()
        });
        if (same) {
          await saveStorageState(account, session.context);
          if (account.role === 'master') {
            try {
              const inspect = await inspectMaster(account, session.page);
              await patchAccount(account.id, { inspect });
            } catch (e) {
              logger.dim(`[${account.email}] 核对顺带侦察失败（不影响核对结果）: ${String(e.message || e).slice(0, 100)}`);
            }
          }
        }
        await addHistory(account.id, { action: 'verify', ok: same, detail: probe.email || `cookie ${probe.cookies}` });
        return { ok: same, detail: same ? `已登录 (${probe.email || 'cookie 有效'})` : `会话属于 ${probe.email}`, probe };
      }
      await setStatus(account.id, 'logged_out', '未登录');
      await addHistory(account.id, { action: 'verify', ok: false, detail: '未登录' });
      return { ok: false, detail: '未登录', probe };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  async doLogin(account, { poolRetry = 0 } = {}) {
    const target = this.resolveSessionTarget(account);
    if (account.parentId && !target.container) return unconfirmedSession('wrong_container');
    const { session, opened } = await this.ensureSession(account, 'login', { publishLaunching: !target.container });
    let keepAlive = false;
    try {
      let r;
      if (target.container) {
        if (!ownsChildSession(session, target)) return unconfirmedSession('wrong_container');
        /* 归属校验（池感知 2026-12-07）：母号容器认 parentId，池容器认 poolContainerId——
           池伪账号 id 是 'pool:<poolId>'，比对时剥前缀。 */
        const stillOwned = () => {
          const a = getAccount(account.id);
          if (!a || a.email !== account.email) return false;
          return target.pool
            ? a.poolContainerId === String(target.owner.id).replace(/^pool:/, '')
            : a.parentId === target.owner.id;
        };
        // 先用 ListAccounts 协议零开页快判是否已在容器内且 Cookie 有效
        const fastProto = await listBrowserAccountsProto(session.context, { allowNewTab: false }).catch(() => null);
        const fastHit = fastProto?.ok
          ? fastProto.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email))
          : null;
        const proof = fastHit
          ? { ok: true, state: 'logged_in', email: account.email, authuser: fastHit.authuser, detail: `已在容器会话列表核对有效 (authuser=${fastHit.authuser})` }
          : await verifyContainerAccount(session.context, account.email);
        if (!stillOwned()) return unconfirmedSession('wrong_container');
        if (proof.ok) {
          r = { ...proof, reused: true, detail: `容器内已登录（已复核目标邮箱${proof.authuser != null ? ` authuser=${proof.authuser}` : ''}，无需重登）` };
        } else if (proof.reason === 'signed_out') {
          /* 池已标满（此前实证撞过 Google 会话上限）→ 跳过注定失败的 AddSession，直接走改派转移 */
          const poolRec = target.pool ? getPoolContainer(String(target.owner.id).replace(/^pool:/, '')) : null;
          if (poolRec?.full) {
            r = { ok: false, state: 'session_limit', detail: '容器已标满（Google 会话上限），跳过撞墙直接改派' };
          } else {
          // Only a normal identifier/chooser can start a fresh attempt. Never
          // navigate the operator's default page, even on first attach or tab failure.
          const page = await session.context.newPage().catch(() => null);
          try {
            r = page ? await loginGoogle(account, page, session.context, {
              addSession: true, rowContainerLogin: true, containerName: `${target.owner.email}.children`, challengeWaitMs: 0, skipSms: true
            }) : unconfirmedSession('unavailable');
          } finally {
            // 登录完毕且窗口还有其他标签页时，随手关掉临时登录标签页，防止批量登录攒出一排废 tab
            if (page && r?.ok && typeof session.context.pages === 'function' && session.context.pages().length > 1) {
              await page.close().catch(() => {});
            }
          }
          }
        } else {
          r = proof; // The verification page, an ambiguous account or an unavailable tab is not a login failure.
        }
        /* 会话上限故障转移（2026-12-14 用户裁决）：AddSession 撞 "maximum number of accounts"
           = 该容器真实会话已满——POOL_CAPACITY 记的是分配数≠会话数（幽灵会话/历史登录残留
           也占 multi-sign-in 槽位）。标池满（后续分配跳过）→ 子号改派别池（无则新开）
           → 本任务在新容器内重试。上限页唯一的 "Click Here" 是签出全部会话，永不点击。 */
        if (r?.state === 'session_limit' && target.pool && poolRetry < 2) {
          const oldPoolId = String(target.owner.id).replace(/^pool:/, '');
          const seen = fastProto?.accounts?.length;
          await markPoolFull(oldPoolId, `撞上限：实际会话 ${seen ?? '?'}，分配占用 ${poolOccupancy(oldPoolId)}/${getPoolContainer(oldPoolId)?.capacity || '?'}`);
          await patchAccount(account.id, { poolContainerId: '' });
          const mv = await assignChildToPool(account.id);
          const failOut = async (detail) => {
            await setStatus(account.id, 'error', detail);
            await bumpStat(account.id, 'loginFail');
            await addHistory(account.id, { action: 'login', ok: false, detail });
            return { ok: false, state: 'session_limit', keepOpen: this.keepOnError(), detail };
          };
          if (!mv.ok) return failOut(`会话上限且改派失败：${mv.detail || '无可用容器'}`);
          logger.warn(`[${account.email}] 容器会话上限，已改派 ${mv.poolName}，新容器内重试登录`);
          /* 新容器串行锁：本任务持的是旧池 busyContainers 键，改派后在新池登录
             必须占住新池键，否则与已排队的同池任务互踩加号槽位。 */
          const newKey = `pool:${mv.poolId}`;
          const dl = Date.now() + 120_000;
          while (this.busyContainers.has(newKey) && Date.now() < dl) await sleep(1500);
          if (this.busyContainers.has(newKey)) return failOut(`已改派 ${mv.poolName} 但容器繁忙，稍后重试`);
          this.busyContainers.add(newKey);
          try {
            return await this.doLogin(getAccount(account.id) || { ...account, poolContainerId: mv.poolId }, { poolRetry: poolRetry + 1 });
          } finally {
            this.busyContainers.delete(newKey);
          }
        }
        if (!stillOwned()) return unconfirmedSession('wrong_container');
        if (r.state === 'session_unconfirmed') {
          const at = Date.now();
          await patchAccount(account.id, { status: r.state, statusDetail: r.detail, statusAt: at, lastCheckAt: at });
          await addHistory(account.id, { action: 'login', ok: false, state: r.state, detail: r.detail });
          return { ...r, keepOpen: true }; // no failure count, no screen or lastLoginAt write
        }
      } else {
        r = await loginGoogle(account, session.page, session.context);
      }
      // 子号登录结果同步进人机检测档案（撞人机 → 判死，DEAD_GATE 自此拦截）
      if (target.container && !r.reused) {
        const scr = await markScreenFromLogin(account, r);
        if (scr === 'dead') logger.warn(`[${account.email}] 人机检测判死: ${r.state} —— 后续凭据动作全部拒执行`);
      }
      const status = STATUS_FROM_LOGIN[r.state] || 'error';
      if (r.ok) {
        const at = Date.now();
        await patchAccount(account.id, {
          status: 'logged_in', statusAt: at,
          statusDetail: r.detail || '登录成功',
          ...(r.reused ? {} : { lastLoginAt: at }),
          lastCheckAt: at
        });
        if (!r.reused) await bumpStat(account.id, 'loginOk');
      } else {
        await setStatus(account.id, status, r.detail || r.state);
        await bumpStat(account.id, 'loginFail');
      }
      await addHistory(account.id, { action: 'login', ok: r.ok, detail: r.detail || r.state });
      /* 登录成功一律留窗：窗口是后续操作（家庭/付款/邀请）的工作台，关了再开
         既慢又增加风险暴露。母号顺手做状态侦察（家庭组+付款资料，只读零副作用），
         结果写进账号 inspect 字段给面板决策用。失败仍按 keepOnError 决定。 */
      if (r.ok) {
        keepAlive = true;
        if (account.role === 'master') {
          try {
            logger.step(`[${account.email}] 母号登录成功，开始状态侦察（家庭组/付款资料）`);
            const inspect = await inspectMaster(account, session.page);
            await patchAccount(account.id, { inspect });
            const f = inspect.family?.state || '?';
            const p = inspect.payments?.state || '?';
            logger.ok(`[${account.email}] 侦察完成: 家庭组=${f} 付款资料=${p}`);
          } catch (e) {
            logger.dim(`[${account.email}] 状态侦察失败（不影响登录结果）: ${String(e.message || e).slice(0, 100)}`);
          }
        }
      } else {
        keepAlive = this.keepOnError();
      }
      return { ...r, keepOpen: keepAlive };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  /**
   * 只监听人工登录（**不导航、不填表、不点按钮**）。
   *
   * 用户手动在窗口里过验证码 / 输密码时用它：任务只是隔一会儿看一眼 cookie 指纹，
   * 确认成功了就把 storageState 落盘、状态改成 logged_in。
   * 绝不能再走 doLogin —— 那条路第一步就把页面导航走，会当场毁掉用户正在操作的现场。
   *
   * 代理策略用 'probe'（只读、不提交凭据），这样即便账号没配代理也不会因为「必检动作」报错；
   * 已有窗口一律复用（ensureSession 默认不关窗），监听的目标就是用户眼前那个窗口。
   *
   * 落盘位置：**成功分支里** saveStorageState(account, session.context) ——
   * 观察器本身不写盘（纯读），由这里统一落盘，与 login 的成功出口保持同一份 storageState 约定。
   */
  async doWatchLogin(account, job) {
    const timeoutMs = Math.max(5000, Number(job?.params?.timeoutMs) || 600000);
    const { session, opened } = await this.ensureSession(account, 'probe');
    let keepAlive = false;
    try {
      logger.step(`[${account.email}] 开始监听人工登录（不导航，最多 ${Math.round(timeoutMs / 60000)} 分钟）`);
      const r = await watchForLogin(session.page, session.context, account, {
        pollMs: config.login?.watchPollMs || 3000,
        timeoutMs,
        onTick: (t) => logger.dim(`  监听中 ${Math.round(t.waitedMs / 1000)}s url=${(t.url || '').slice(0, 80)}`)
      });

      if (r.ok) {
        // 关键：cookie 只在内存里等于没登录，进程一关就丢
        const saved = await saveStorageState(account, session.context);
        await setStatus(account.id, 'logged_in', '人工登录成功 (cookie 已保存)');
        await patchAccount(account.id, { lastLoginAt: Date.now(), lastCheckAt: Date.now() });
        await bumpStat(account.id, 'loginOk');
        await addHistory(account.id, { action: 'watchlogin', ok: true, detail: r.email || 'logged_in' });
        logger.ok(`[${account.email}] 人工登录成功，storageState ${saved ? '已保存' : '保存失败'}`);
        keepAlive = true;
        return {
          ok: true,
          keepOpen: true,
          detail: saved ? '人工登录成功，storageState 已保存' : '人工登录成功，但 storageState 保存失败',
          email: r.email || '',
          waitedMs: r.waitedMs
        };
      }

      // 状态一律写字面量：test-parser 会静态检查「setStatus 的第二个参数必须是 STATUS 白名单里的字面量」，
      // 三元表达式过不了那道闸（也确实是好闸：动态拼出来的状态名最容易漏进 UI）
      if (r.reason === 'page_closed') await setStatus(account.id, 'pending', r.reason);
      else await setStatus(account.id, 'needs_verification', r.reason);
      await addHistory(account.id, { action: 'watchlogin', ok: false, detail: r.reason });
      logger.warn(`[${account.email}] 监听结束（未确认登录）: ${r.reason}，已等 ${Math.round((r.waitedMs || 0) / 1000)}s`);
      // 窗口被关掉就别再 keepOpen（那会让调用方以为还能继续用这个 session）
      keepAlive = r.reason !== 'page_closed';
      return { ok: false, keepOpen: keepAlive, detail: r.reason, waitedMs: r.waitedMs };
    } finally {
      // 保持浏览器常开供连续操作（仅当用户自己关了窗口 page_closed 时清理死表项）
      if (opened && !keepAlive && !session?.profileOwner && !isSessionAlive(session)) {
        await closeSession(this.resolveSessionTarget(account).key).catch(() => {});
      }
    }
  }

  async doQrDowngrade(account) {
    const { session, opened } = await this.ensureSession(account, 'qrdowngrade');
    let keepAlive = false;
    try {
      const { page, context } = session;
      // 不在挑战页就先走登录入口，把二维码挑战逼出来
      if (!isQrChallengeUrl(page.url())) {
        await goto(page, config.login.signInUrl, { timeout: 45000 });
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          if (isQrChallengeUrl(page.url())) break;
          if (/g\.co\/verify\/[A-Za-z0-9_-]+/.test(await pageText(page))) break;
          await sleep(700);
        }
      }

      const r = await downgradeQr(page, context, account);
      await addHistory(account.id, {
        action: 'qrdowngrade',
        ok: r.ok,
        detail: `${r.stage || '-'}/${r.smsOpenedWith || '-'}: ${r.detail}`
      });
      if (r.ok) {
        await setStatus(account.id, 'sms_required', r.detail);
        keepAlive = true; // 停在短信页，等人 / 接码服务填号收码
      } else {
        await setStatus(account.id, 'needs_verification', r.detail);
        keepAlive = this.keepOnError();
      }
      if (!keepAlive && r.finalize) await r.finalize().catch(() => {});
      return { ok: r.ok, detail: r.detail, stage: r.stage, rid: r.rid, nextUrl: r.nextUrl, keepOpen: keepAlive };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  async ensureLoggedIn(account, session, { fresh = false, relogin = true } = {}) {
    const target = this.resolveSessionTarget(account);
    if (target.container) {
      // 优先走 ListAccounts 协议零导航取证（~100ms 拿准确 authuser + Cookie 有效状态）；不可用时回落 scanless 单页取证
      const proto = await listBrowserAccountsProto(session.context, { allowNewTab: true }).catch(() => null);
      const hit = proto?.ok ? proto.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email)) : null;
      if (hit) {
        return { ok: true, authuser: Number.isSafeInteger(hit.authuser) ? hit.authuser : null };
      }
      if (!proto?.ok) {
        const { verifyContainerAccount } = await import('./google/container-identity.js');
        const proof = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
        if (proof?.ok) return { ok: true, authuser: Number.isSafeInteger(proof.authuser) ? proof.authuser : null };
      }
      logger.warn(`[${account.email}] 容器内无本号会话，执行 AddSession 补登`);
      const page = await this.workPage(session, fresh);
      const r0 = await loginGoogle(account, page, session.context, {
        addSession: true,
        containerName: `${target.owner.email}.children`,
        challengeWaitMs: 0 // 撞人机 → 判死 break，不等人工
      });
      await markScreenFromLogin(account, r0); // 撞人机 → 判死归档
      /* 非 doLogin 主链（familyaccept/agauth 等借道 ensureLoggedIn）撞上 session_limit
         时没有改派通道——但至少把池标满：后续分配立即跳过，免得个个都来撞一遍。 */
      if (r0?.state === 'session_limit' && target.pool) {
        const pid = String(target.owner.id).replace(/^pool:/, '');
        await markPoolFull(pid, `${account.email} 补登撞上限`).catch(() => {});
      }
      if (r0.ok) {
        await patchAccount(account.id, {
          status: 'logged_in',
          statusDetail: r0.detail,
          lastLoginAt: Date.now(),
          lastCheckAt: Date.now()
        });
        await bumpStat(account.id, 'loginOk');
      } else {
        await setStatus(account.id, STATUS_FROM_LOGIN[r0.state] || 'error', r0.detail || r0.state);
        await bumpStat(account.id, 'loginFail');
      }
      await addHistory(account.id, { action: 'login', ok: r0.ok, detail: r0.detail || r0.state });
      return { ok: r0.ok, login: r0 };
    }
    const probe = await probeLogin(session.page, session.context, { navigate: true });
    if (probe.loggedIn && (!probe.email || sameGoogleAccount(probe.email, account.email))) return { ok: true, probe };
    /* 母号类操作会话失效门禁（2026-12-14 用户裁决，gray26220 实证）：
       掉登录后自动重登会撞 reCAPTCHA 人机墙（等 300s 人工 + CDP 挂死风险）——
       relogin:false 时直接弃单标 logged_out，由人工登录恢复后再跑。 */
    if (!relogin) {
      const why = probe.email ? `窗内会话为 ${probe.email}` : 'cookie 已失效';
      logger.warn(`[${account.email}] 会话失效（${why}），不执行家庭操作——需先手动登录恢复`);
      await setStatus(account.id, 'logged_out', `会话失效（${why}）`).catch(() => {});
      return { ok: false, sessionInvalid: true, detail: `母号会话失效（${why}）——先跑「登录」恢复后再试`, probe };
    }
    logger.warn(`[${account.email}] 会话无效，先执行登录`);
    const r = await loginGoogle(account, session.page, session.context);
    if (r.ok) {
      await patchAccount(account.id, {
        status: 'logged_in',
        statusDetail: r.detail,
        lastLoginAt: Date.now(),
        lastCheckAt: Date.now()
      });
      await bumpStat(account.id, 'loginOk');
    } else {
      await setStatus(account.id, STATUS_FROM_LOGIN[r.state] || 'error', r.detail || r.state);
      await bumpStat(account.id, 'loginFail');
    }
    await addHistory(account.id, { action: 'login', ok: r.ok, detail: r.detail || r.state });
    return { ok: r.ok, login: r };
  }

  async doFamily(account, job) {
    if (account.parentId || account.role === 'child') {
      return { ok: false, detail: '家庭邀请只能由母号发出——请对母号执行 family（批量端已自动重定向）' };
    }
    /* 只邀请明确选中的子号：不再兜底拉出容器内全部未加入子号，避免误邀未勾选成员。 */
    const rawList = job?.params?.explicitInvitees
      ? job?.params?.invitees || []
      : job?.params?.invitees?.length
        ? job.params.invitees
        : config.family?.invitees || [];
    const invitees = [...new Set(rawList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
    if (!invitees.length) {
      return { ok: false, detail: '未选择要邀请的子号——请先勾选具体成员后再邀请' };
    }
    const { session, opened } = await this.ensureSession(account, 'family');
    let keepAlive = false;
    try {
      const auth = await this.ensureLoggedIn(account, session, { relogin: false });
      if (!auth.ok) {
        keepAlive = this.keepOnError();
        return { ok: false, detail: `登录失败，未执行邀请: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
      }

      const overview = await readFamilyOverview(account, session.page);
      /* 协议直发（2026-12-03，用户实证：UI 驱动找不到按钮反复失败）。
         xN05r batchexecute 不需要 rapt——UI 那条路死就死在按钮定位/重验证门。 */
      const { inviteViaRpc, listFamilyEntries } = await import('./google/family-proto.js');
      await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(1500);
      const serverEntries = await listFamilyEntries(session.page, { authuser: 0 }).catch(() => ({ entries: [] }));
      const pendingOnServer = (serverEntries.entries || []).filter((e) => e.kind === 'invitation' && e.email).map((e) => e.email);
      const memberOnServer = (serverEntries.entries || []).filter((e) => e.kind === 'member' && e.email).map((e) => e.email);
      const results = [];
      for (const email of invitees) {
        /* 额度保护（2026-12-11 用户裁决）：Google 对邀请有频率额度，重复发会烧额度。
           发送前先查本母号 details——已有该邮箱待处理邀请 → 跳过发送直接进接受环节；
           已是成员 → 也跳过。发出去但服务端尚未落 SSR 的，由 inviteViaRpc 内 ~23s 复核兜底。 */
        if (memberOnServer.some((em) => sameGoogleAccount(em, email))) {
          results.push({ ok: true, invitee: email, state: 'member', detail: '已在家庭组' });
          logger.info(`[${account.email}] ${email} 已是家庭成员，跳过`);
          continue;
        }
        if (pendingOnServer.some((em) => sameGoogleAccount(em, email))) {
          results.push({ ok: true, invitee: email, state: 'pending', detail: '已有待处理邀请，跳过发送' });
          logger.info(`[${account.email}] ${email} 已有待处理邀请，跳过发送（省邀请额度），直接进接受环节`);
          continue;
        }
        const r = await inviteViaRpc(session.page, email, { authuser: 0, log: (m) => logger.dim(`[${account.email}] ${m}`) });
        const state = r.ok ? 'sent' : 'error';
        results.push({ ok: Boolean(r.ok), invitee: email, state, detail: (r.errCode ? `RPC[${r.errCode}]` : r.error || r.snippet || '').slice(0, 120) });
        logger[r.ok ? 'info' : 'warn'](`[${account.email}] 协议邀请 ${email}: ${r.ok ? '已发出' : `失败 ${r.errCode || r.error || r.snippet || ''}`.slice(0, 90)}`);
        await sleep(1800); // 协议很快，节奏上别太机枪
      }
      const sent = results.filter((r) => r.state === 'sent').length;
      const pendingCount = results.filter((r) => r.state === 'pending').length;
      const memberCount = results.filter((r) => r.state === 'member').length;
      // 邀请发出成功/已有待处理邀请的子号立即标 sent；已入组标 joined
      for (const r of results.filter((x) => x.ok)) {
        const child = listAccounts().find((a) => sameGoogleAccount(a.email, r.invitee) && a.parentId === account.id);
        if (child) await patchAccount(child.id, { inviteState: r.state === 'member' ? 'joined' : 'sent', lastCheckAt: Date.now() });
      }
      // 母号链路里由 doChainMaster 逐个成功子号 +1，这里不重复计（countStat:false）
      if (sent && job?.params?.countStat !== false) await bumpStat(account.id, 'familySent', sent);

      // 连续「邀请并加入」：母号发完邀请（或目标子号本就有待处理邀请）后，自动给所选子号入队 familyaccept 完成加入
      const queuedAccept = [];
      if (job?.params?.autoAccept !== false) {
        for (const r of results) {
          if (r.state === 'member') continue; // 已在组，无需再排接受
          const child = listAccounts().find((a) => sameGoogleAccount(a.email, r.invitee) && a.parentId === account.id);
          if (!child || child.screen?.state === 'dead') continue;
          const alreadyPending =
            child.inviteState === 'sent' ||
            pendingOnServer.some((em) => sameGoogleAccount(em, child.email));
          if (!r.ok && !alreadyPending) continue;
          if (!r.ok && alreadyPending) {
            logger.info(`[${account.email}] ${child.email} 已有待处理邀请，继续推进子号自动接受加入`);
          }
          try {
            const aj = this.submit({ accountId: child.id, action: 'familyaccept', params: { masterId: account.id } });
            queuedAccept.push(aj);
          } catch (e) {
            if (e && e.code === 'DUPLICATE_JOB' && e.existingJobId) {
              queuedAccept.push({ id: e.existingJobId, accountId: child.id, duplicate: true });
            } else {
              logger.warn(`[${account.email}] 子号 ${child.email} 自动加入入队失败: ${e.message}`);
            }
          }
        }
        if (queuedAccept.length) {
          logger.info(`[${account.email}] 邀请并加入：已自动排入 ${queuedAccept.length} 个子号接受并加入家庭组`);
        }
      }

      const ok = sent > 0 || queuedAccept.length > 0 || memberCount > 0;
      const parts = [`新发邀请 ${sent}`];
      if (pendingCount) parts.push(`已有邀请 ${pendingCount}`);
      if (memberCount) parts.push(`已入组 ${memberCount}`);
      const failed = results.length - sent - pendingCount - memberCount;
      if (failed) parts.push(`失败 ${failed}`);
      if (queuedAccept.length) parts.push(`已排入 ${queuedAccept.length} 个子号加入`);
      const summary = parts.join(' · ');
      await patchAccount(account.id, {
        status: ok ? 'logged_in' : account.status === 'logged_in' ? 'logged_in' : account.status,
        statusDetail: summary,
        lastCheckAt: Date.now()
      });
      await addHistory(account.id, {
        action: 'family',
        ok,
        detail: results.map((r) => `${r.invitee}:${r.state}`).join(', ').slice(0, 300)
      });
      keepAlive = true; // 母号窗一律留开：用户要实时盯操作纠错
      return {
        ok,
        detail: summary,
        results,
        queuedAccept: queuedAccept.map((j) => j.id),
        overview,
        keepOpen: keepAlive
      };
    } finally {
      // 母号窗永不自动关：用户要实时盯操作纠错，只认显式 close
    }
  }

  /** 取消待处理邀请：母号专属，协议直发。params.emails 指定要取消的邮箱；缺省=全部待处理。 */
  async doFamilyCancel(account, job) {
    if (account.parentId || account.role === 'child') return { ok: false, detail: '取消邀请只能由母号执行' };
    const { session, opened } = await this.ensureSession(account, 'familycancel');
    try {
      const auth = await this.ensureLoggedIn(account, session, { relogin: false });
      if (!auth.ok) return { ok: false, detail: `登录失败: ${auth.login?.detail || ''}`, keepOpen: this.keepOnError() };
      const { listFamilyEntries, cancelInvitationRpc } = await import('./google/family-proto.js');
      await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(1200);
      const { entries } = await listFamilyEntries(session.page, { authuser: 0 });
      const want = (job?.params?.emails || []).map((e) => String(e).toLowerCase());
      const targets = entries.filter((e) => e.kind === 'invitation' && (!want.length || want.some((w) => sameGoogleAccount(w, e.email))));
      if (!targets.length) return { ok: true, detail: `无匹配待处理邀请（当前共 ${entries.filter((e) => e.kind === 'invitation').length} 条）`, entries };
      const results = [];
      for (const t of targets) {
        const r = await cancelInvitationRpc(session.page, t.id, { authuser: 0 });
        results.push({ email: t.email || t.name, id: t.id, ok: Boolean(r.ok), detail: (r.errCode || r.error || '').slice(0, 80) });
        logger[r.ok ? 'info' : 'warn'](`[${account.email}] 取消邀请 ${t.email || t.name}: ${r.ok ? '已取消' : '失败 ' + (r.errCode || r.error || '')}`);
        await sleep(1200);
        // 取消同时把子号 inviteState 打回 none
        const child = listAccounts().find((a) => sameGoogleAccount(a.email, t.email) && a.parentId === account.id);
        if (r.ok && child) await patchAccount(child.id, { inviteState: 'none', lastCheckAt: Date.now() });
      }
      const okN = results.filter((r) => r.ok).length;
      return { ok: okN > 0, detail: `取消 ${okN}/${results.length}`, results, keepOpen: true };
    } finally {
      // 母号窗一律留开：用户要实时盯操作纠错
    }
  }

  /** 同步家庭成员（2026-12-12 独立动作）：只刷新 inspect.family（家庭态 + 成员名单 + 待处理邀请），
   *  不跑 payments/subscription 侦察，不重登。母号/无归属独立号专属。
   *
   *  权威口径 = **渲染态 DOM**（listFamilyEntries）：SSR fetch 的 memberRefs 是彩票——
   *  details 成员行客户端取数渲染，任意窗口期可为 0 行（fyv3827 假踢出同族坑）。
   *  proto 探测仍跑（拿 state/sharing/detail），但成员存在性以 DOM 名单为准：
   *  DOM 有 proto 无 → 按 DOM 重建；DOM 无 proto 有 → 判僵尸档案剔除；
   *  邮箱/真名统一由 probeFamilyFast 内渲染态补抓（SSR 邮箱正则=全错配案已删）。 */
  async doFamilySync(account, job) {
    /* 池内账号无独立窗：family/details 恒按 authuser=0 读，会拿到同池别人的家庭——
       只允许母号/独立窗独立号（一窗一号，authuser=0 必为本人）。 */
    if (account.parentId || account.role === 'child' || account.poolContainerId) {
      return { ok: false, detail: '同步家庭成员只能由母号（或独立窗的独立号）执行——池内账号无独立窗' };
    }
    const { session } = await this.ensureSession(account, 'familysync');
    try {
      const auth = await this.ensureLoggedIn(account, session, { relogin: false });
      if (!auth.ok) {
        return { ok: false, detail: `登录失败，未同步: ${auth.login?.detail || ''}`, keepOpen: this.keepOnError() };
      }
      const { listFamilyEntries, probeMemberEmailsRpc } = await import('./google/family-proto.js');
      const { probeFamilyFast } = await import('./google/inspect.js');

      // 1) 渲染态 DOM 名单（成员 + 待处理邀请）：必须真在 family/details 页（同 doFamilyRemove 教训）
      if (!/myaccount\.google\.com\/.*family/.test(session.page.url())) {
        await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(800);
      }
      let listed = await listFamilyEntries(session.page, { authuser: 0 });
      let rows = Array.isArray(listed?.entries) ? listed.entries : [];
      let hasAuth = Boolean(listed?.hasAuth);
      for (let scanRetry = 0; scanRetry < 2 && hasAuth && !rows.length; scanRetry++) {
        if (/family\/details/.test(session.page.url())) {
          await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        } else {
          await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        }
        await sleep(2500);
        listed = await listFamilyEntries(session.page, { authuser: 0 });
        rows = Array.isArray(listed?.entries) ? listed.entries : [];
        hasAuth = hasAuth || Boolean(listed?.hasAuth);
      }

      // 2) proto 探测（state/memberCount/sharing/detail + SSR 邮箱）
      const fresh = await probeFamilyFast(session.page, { accountEmail: account.email });
      fresh.checkedAt = Date.now();

      // 3) DOM 复核成员存在性（仅管理员态有成员名单可校）
      let domVerified = false;
      if (fresh?.state === 'manager' && rows.length) {
        const isManagerEntry = (e) => /manager|管理员/i.test(String(e.role || ''));
        const domMembers = rows.filter((e) => e.kind === 'member' && !isManagerEntry(e));
        const domInvites = rows.filter((e) => e.kind === 'invitation');
        fresh.invitations = domInvites.map((e) => ({ id: String(e.id), name: e.name || '', email: e.email || '' }));

        const ssrRefs = Array.isArray(fresh.memberRefs) ? fresh.memberRefs : [];
        const ssrById = new Map(ssrRefs.map((r) => [/\/g\/(-?\d+)/.exec(r.href || '')?.[1] || '', r]));
        const missingEmailIds = [];
        fresh.memberRefs = domMembers.map((e) => {
          const id = String(e.id);
          const ssr = ssrById.get(id)
            || ssrRefs.find((r) => (e.email && r.email && sameGoogleAccount(r.email, e.email)) || (e.name && r.name && r.name === e.name));
          const email = String(e.email || ssr?.email || '').toLowerCase();
          /* 占位名「Member」也算缺信息——详情行抓不到真名时，成员页渲染态补抓顺带捞真名 */
          const namePh = /^(member|成员)$/i.test(String(e.name || ssr?.name || '').trim());
          const name = e.name || ssr?.name || '';
          if (!email || !name || namePh) missingEmailIds.push(id);
          return { name, href: `https://myaccount.google.com/family/member/g/${id}`, email };
        });
        if (missingEmailIds.length) {
          const emMap = await probeMemberEmailsRpc(session.page, missingEmailIds, { authuser: 0 }).catch(() => ({}));
          for (const ref of fresh.memberRefs) {
            const id = /\/g\/(-?\d+)/.exec(ref.href)?.[1] || '';
            const info = emMap?.[id];
            if (!info) continue;
            if (!ref.email) ref.email = (info.emails || []).find((em) => !sameGoogleAccount(em, account.email)) || '';
            if ((!ref.name || /^(member|成员)$/i.test(ref.name)) && info.name) ref.name = info.name;
          }
        }
        fresh.members = fresh.memberRefs.map((r) => r.name || r.email).filter(Boolean);
        fresh.memberCount = fresh.memberRefs.length;
        fresh.full = fresh.memberCount + 1 >= 6;
        const invNote = fresh.invitations.length ? `，待处理邀请 ${fresh.invitations.length}` : '';
        fresh.detail = `家庭管理员，成员 ${fresh.memberCount}/5${fresh.full ? '（已满员）' : ''}${fresh.sharing === 'on' ? '，共享已开' : ''}${invNote}`;
        domVerified = true;
      } else if (fresh?.state === 'manager') {
        logger.warn(`[${account.email}] details DOM 复核拿不到名单（hasAuth=${hasAuth}），memberRefs 采用探测原值——可能不完整`);
      }
      fresh.domVerified = domVerified;

      /* 订阅复核（可选参数 withSubscription，2026-12-14 用户裁决）：拉子号入组后的自动
         同步会带上——子号行「共享·X」徽章读母号 inspect.subscription + family.sharing，
         加入即刷新，不等下次母号登录侦察。 */
      let freshSub = null;
      if (job?.params?.withSubscription) {
        const { probeSubscription } = await import('./google/inspect.js');
        const { probeSubscriptionProto } = await import('./google/probe-proto.js');
        freshSub = (await probeSubscriptionProto(session.page).catch(() => null))
          || (await probeSubscription(session.page).catch(() => null));
      }

      // 4) 合并写回（保留 payments/subscription 旧结果）
      const merged = { ...(getAccount(account.id)?.inspect || {}), family: fresh };
      if (freshSub) merged.subscription = freshSub;
      const detail = fresh.state === 'manager'
        ? `成员同步完成：${fresh.memberCount ?? '?'} 名成员${(fresh.invitations || []).length ? ` + ${fresh.invitations.length} 条待处理邀请` : ''}`
        : `同步完成：${fresh.detail || fresh.state || '未知'}`;
      const detailFull = freshSub ? `${detail}；订阅=${freshSub.state}` : detail;
      await patchAccount(account.id, { inspect: merged, statusDetail: detailFull, lastCheckAt: Date.now() });
      await addHistory(account.id, { action: 'familysync', ok: true, detail: detailFull });
      return {
        ok: true, detail: detailFull, state: fresh.state,
        memberCount: fresh.memberCount, members: fresh.memberRefs || [],
        invitations: fresh.invitations || [], domVerified,
        keepOpen: true
      };
    } finally {
      // 母号窗永不自动关：用户要实时盯操作纠错，只认显式 close
    }
  }

  /** 移除家庭成员（支持单个 memberName/memberHref 或批量 params.members 子号列表）：母号专属。
   *  - 已进家庭成员：协议优先 removeMemberRpc（Csu7b），失败回落 UI 流程，写踢出台账 + 子号 inviteState 复位 none
   *  - 待接受邀请子号：自动走 cancelInvitationRpc（fijTGe）取消邀请 + 子号 inviteState 复位 none
   *  - 成功后重跑一次家庭侦察并合并进 inspect（保留付款/订阅结果） */
  async doFamilyRemove(account, job) {
    if (account.parentId || account.role === 'child') {
      return { ok: false, detail: '移除家庭成员只能由母号执行' };
    }
    const isBatch = Array.isArray(job?.params?.members);
    const targets = isBatch
      ? job.params.members.filter((m) => m && (m.email || m.name || m.href || m.childId))
      : [{
          name: job?.params?.memberName || '',
          href: job?.params?.memberHref || '',
          email: job?.params?.memberEmail || '',
          childId: job?.params?.childId || ''
        }];
    if (!targets.length || (!isBatch && !targets[0].name && !targets[0].href && !targets[0].email)) {
      return { ok: false, detail: isBatch ? '请先勾选要踢出家庭的子号' : '缺少成员标识（memberName/memberHref）' };
    }

    const { session } = await this.ensureSession(account, 'familyremove');
    let keepAlive = false;
    const dryRun = Boolean(job?.params?.dryRun);
    try {
      const auth = await this.ensureLoggedIn(account, session, { relogin: false });
      if (!auth.ok) {
        keepAlive = this.keepOnError();
        return { ok: false, detail: `登录失败，未执行移除: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
      }

      const {
        listFamilyEntries,
        removeMemberRpc,
        cancelInvitationRpc,
        probeMemberEmailsRpc
      } = await import('./google/family-proto.js');

      let entries = [];
      let hasFamilyAuth = false;
      if (!dryRun) {
        /* 必须在 family/details 页面上：停在 myaccount 其他页时 listFamilyEntries 不会
           自行导航，原地扫描必得 0 行（它只认 url 含 myaccount.google.com）。 */
        if (!/myaccount\.google\.com\/.*family/.test(session.page.url())) {
          await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await sleep(800);
        }
        const listed = await listFamilyEntries(session.page, { authuser: 0 });
        entries = Array.isArray(listed?.entries) ? listed.entries : [];
        hasFamilyAuth = Boolean(listed?.hasAuth);
        /* 渲染彩票防护（2026-12-12 fyv3827 假移除案）：details 成员行是客户端取数渲染，
           任意窗口期可为 0 行；hasAuth 靠 SNlM0e 令牌判定与成员行无关。
           有鉴权却 0 行时必须重扫再信——否则空 entries 会让下面"实况否决"/not_in_family
           分支把还在家庭里的成员误判成"已不在"假成功（RPC 根本没发）。 */
        for (let scanRetry = 0; scanRetry < 2 && hasFamilyAuth && !entries.length; scanRetry++) {
          if (/family\/details/.test(session.page.url())) {
            await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
          } else {
            await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          }
          await sleep(2500);
          const rel = await listFamilyEntries(session.page, { authuser: 0 });
          entries = Array.isArray(rel?.entries) ? rel.entries : [];
          hasFamilyAuth = hasFamilyAuth || Boolean(rel?.hasAuth);
        }
        if (hasFamilyAuth && !entries.length) {
          logger.warn(`[${account.email}] family/details 重扫后仍 0 行成员条目——按空名单继续，若家庭实有成员请复核渲染`);
        }
      }

      let memberEmailsMap = null;
      const newKicks = [];
      const results = [];
      let changedServer = false;

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const childAcc = t.childId
          ? getAccount(t.childId)
          : t.email
            ? listAccounts().find((a) => a.parentId === account.id && sameGoogleAccount(a.email, t.email))
            : null;
        const targetEmail = String(
          t.email || childAcc?.email || (String(t.name || '').includes('@') ? t.name : '')
        ).trim().toLowerCase();
        const label = targetEmail || t.name || t.href || '?';

        const acc0 = getAccount(account.id);
        const refs = acc0?.inspect?.family?.memberRefs || [];
        let memberHref = t.href || '';
        let memberId = /\/g\/(-?\d+)/.exec(memberHref)?.[1] || '';
        const hitRef = refs.find((x) =>
          (memberHref && x.href === memberHref) ||
          (targetEmail && x.email && sameGoogleAccount(x.email, targetEmail)) ||
          (t.name && x.name === t.name)
        );
        if (!memberId && hitRef?.href) {
          memberHref = hitRef.href;
          memberId = /\/g\/(-?\d+)/.exec(memberHref)?.[1] || '';
        }

        /* 母号护栏（zeolrgqdxuaq 错配案）：移除目标永远不可能是家庭管理员自己——
           任何匹配路径命中 manager 条目都是错配信号，直接跳过，绝不采用其 ID。 */
        const isManagerEntry = (e) => /manager|管理员/i.test(String(e.role || ''));
        if (!memberId && !dryRun) {
          const hitEntry = entries.find((e) =>
            e.kind === 'member' && !isManagerEntry(e) &&
            ((targetEmail && e.email && sameGoogleAccount(e.email, targetEmail)) || (t.name && e.name === t.name))
          );
          if (hitEntry) memberId = hitEntry.id;
        }

        if (!memberId && !dryRun && targetEmail) {
          const memberIds = entries.filter((e) => e.kind === 'member').map((e) => e.id);
          if (memberIds.length && !memberEmailsMap) {
            memberEmailsMap = await probeMemberEmailsRpc(session.page, memberIds, { authuser: 0 });
          }
          if (memberEmailsMap) {
            const byPage = entries.find((e) =>
              e.kind === 'member' && !isManagerEntry(e) &&
              (memberEmailsMap[e.id]?.emails || []).some((em) => !sameGoogleAccount(em, account.email) && sameGoogleAccount(em, targetEmail))
            );
            if (byPage) {
              memberId = byPage.id;
              if (!memberHref) memberHref = `https://myaccount.google.com/family/member/g/${byPage.id}`;
            }
          }
        }

        /* 实况否决（zeolrgqdxuaq 僵尸档案实证 2026-12-05）：memberRefs 里的 href 可能是
           成员早已不在家庭的僵尸档案——details 实况扫描才是权威。entries 里没有这个成员，
           移除目标幂等成立，不能拿死 ID 去撞 RPC errCode 再撞回退页死按钮。 */
        if (memberId && !dryRun && hasFamilyAuth) {
          const stillMember = entries.some((e) => e.kind === 'member' && (
            String(e.id) === String(memberId) ||
            (targetEmail && e.email && sameGoogleAccount(e.email, targetEmail)) ||
            (t.name && e.name === t.name)
          ));
          if (!stillMember) {
            if (childAcc) await markChildFamilyKicked(childAcc, account.email);
            logger.info(`[${account.email}] ${label} 已不在家庭组（实况扫描无此成员，状态已同步）`);
            results.push({ target: label, ok: true, state: 'not_in_family', detail: `${label} 已不在家庭组（状态已同步）`, method: 'noop' });
            continue;
          }
        }

        // 若不是正式成员，检查是否处于待接受邀请（invitation）状态，是则直接协议取消邀请
        if (!memberId && !dryRun) {
          const invHit = entries.find((e) =>
            e.kind === 'invitation' &&
            ((targetEmail && sameGoogleAccount(e.email || e.name, targetEmail)) || (t.name && e.name === t.name))
          );
          if (invHit) {
            const cr = await cancelInvitationRpc(session.page, invHit.id, { authuser: 0 });
            if (cr.ok) {
              changedServer = true;
              if (childAcc) await markChildFamilyKicked(childAcc, account.email);
              logger.ok(`[${account.email}] 取消待处理邀请 ${label}: 已取消`);
              results.push({ target: label, ok: true, state: 'cancelled_invite', detail: `已取消待处理邀请 ${label}`, method: 'protocol' });
            } else {
              const errMsg = (cr.errCode || cr.error || '未知错误').slice(0, 80);
              logger.warn(`[${account.email}] 取消待处理邀请 ${label} 失败: ${errMsg}`);
              results.push({ target: label, ok: false, state: 'cancel_failed', detail: `取消邀请失败: ${errMsg}` });
            }
            if (i + 1 < targets.length) await sleep(800);
            continue;
          }

          // 批量踢子号场景：服务端家庭页已鉴权且既无该成员也无待处理邀请 → 幂等同步子号状态
          if (isBatch && hasFamilyAuth) {
            if (childAcc) await markChildFamilyKicked(childAcc, account.email);
            logger.info(`[${account.email}] ${label} 当前不在家庭组内（已同步状态）`);
            results.push({ target: label, ok: true, state: 'not_in_family', detail: `${label} 不在家庭组内（状态已同步）`, method: 'noop' });
            continue;
          }
        }

        let r = null;
        if (!dryRun && memberId) {
          if (!session.page.url().includes('myaccount.google.com')) {
            await session.page.goto('https://myaccount.google.com/family/details?hl=en', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            await sleep(600);
          }
          const rr = await removeMemberRpc(session.page, memberId, { authuser: 0 });
          if (rr.ok) {
            r = { ok: true, detail: `协议移除成员 ${label}`, state: 'removed', method: 'protocol' };
            logger.ok(`[${account.email}] 协议移除成员 ${label}: 已移除`);
          } else {
            logger.warn(`[${account.email}] 协议移除 ${label} 失败（回落 UI 流程）: ${rr.errCode ? `RPC errCode=${rr.errCode}（成员不存在/会话失效）` : rr.error || rr.snippet || ''}`.slice(0, 130));
          }
        } else if (!dryRun) {
          logger.dim(`[${account.email}] 未解析到 ${label} 的 memberId，走 UI 移除流程`);
        }

        if (!r) {
          const uiMember = {
            name: hitRef?.name || t.name || targetEmail,
            href: memberHref || (memberId ? `https://myaccount.google.com/family/member/g/${memberId}` : ''),
            email: targetEmail
          };
          r = await removeFamilyMember(account, session.page, uiMember, { dryRun });
          if (r?.ok) r.method = 'ui';
        }

        if (r?.ok && !dryRun) {
          changedServer = true;
          const entryEmail = targetEmail || hitRef?.email || '';
          newKicks.push({
            email: entryEmail,
            name: hitRef?.name || t.name || '',
            memberId: memberId || /\/g\/(-?\d+)/.exec(memberHref)?.[1] || '',
            at: Date.now(),
            method: r.method || 'ui'
          });
          const matchedChild = childAcc || (entryEmail
            ? listAccounts().find((a) => a.parentId === account.id && sameGoogleAccount(a.email, entryEmail))
            : null);
          if (matchedChild) {
            await markChildFamilyKicked(matchedChild, account.email);
          }
        }
        /* not_found 幂等转化：成员已不在家庭 = 移除目标本身就成立（死 member URL 回退页实证）。
           按 not_in_family 记成功并顺手同步子号邀请态，绝不能当失败吓人。 */
        if (r && !r.ok && r.state === 'not_found') {
          if (childAcc) await markChildFamilyKicked(childAcc, account.email);
          r = { ...r, ok: true, state: 'not_in_family', detail: `${label} 已不在家庭组（无需移除，状态已同步）` };
        }
        results.push({ target: label, ok: Boolean(r?.ok), state: r?.state || 'unknown', detail: r?.detail || '', method: r?.method || '' });
        if (i + 1 < targets.length) await sleep(1000);
      }

      if (newKicks.length && !dryRun) {
        try {
          const curAcc = getAccount(account.id);
          const kicks = [...newKicks, ...(curAcc?.familyKicks || [])].slice(0, 50);
          await patchAccount(account.id, { familyKicks: kicks });
        } catch (e) {
          logger.dim(`[${account.email}] 踢出台账记账失败（不影响移除结果）: ${e.message}`);
        }
      }

      if (changedServer && !dryRun) {
        try {
          const { probeFamilyFast } = await import('./google/inspect.js');
          const fresh = await probeFamilyFast(session.page, { accountEmail: account.email });
          const merged = { ...(getAccount(account.id)?.inspect || {}), family: fresh, checkedAt: Date.now() };
          await patchAccount(account.id, { inspect: merged });
          logger.dim(`[${account.email}] 移除后重侦察: ${fresh.state} ${fresh.detail}`);
        } catch (e) {
          logger.warn(`[${account.email}] 移除后重侦察失败（不影响移除结果）: ${e.message}`);
        }
      }

      if (!isBatch) {
        const one = results[0] || { ok: false, detail: '未执行', state: 'unknown' };
        await addHistory(account.id, { action: 'familyremove', ok: one.ok, detail: `${one.target}: ${one.detail}`.slice(0, 300) });
        keepAlive = !one.ok && this.keepOnError();
        return { ok: one.ok, detail: one.detail, state: one.state, keepOpen: keepAlive };
      }

      const okCount = results.filter((x) => x.ok).length;
      const summary = `踢出家庭 ${okCount}/${results.length} 完成`;
      await patchAccount(account.id, { statusDetail: summary, lastCheckAt: Date.now() });
      await addHistory(account.id, {
        action: 'familyremove',
        ok: okCount > 0,
        detail: results.map((x) => `${x.target}:${x.state}`).join(', ').slice(0, 300)
      });
      return { ok: okCount > 0, detail: summary, results, keepOpen: true };
    } finally {
      // 容器窗（session.profileOwner）永不自动关——共享工作台，只认显式 close
      // 母号窗永不自动关：用户要实时盯操作纠错，只认显式 close
    }
  }

  /**
   * 开启家庭组 + 开启 Google One 家庭共享（母号/独立号专属，子号无权）。
   * 两步幂等：createFamilyGroup（details→createconfirmation→Confirm）
   * → enableOneSharing（one.google.com/settings 开关→details 复核）。
   * 成功后重侦察家庭状态合并进 inspect（共享态 UI 要用）。
   */
  async doFamilySetup(account) {
    if (account.parentId) {
      return { ok: false, detail: '只对母号/独立号有效（子号无权创建家庭组）' };
    }
    const { session, opened } = await this.ensureSession(account, 'family');
    let keepAlive = false;
    try {
      const auth = await this.ensureLoggedIn(account, session, { relogin: false });
      if (!auth.ok) {
        keepAlive = this.keepOnError();
        return { ok: false, detail: `登录失败，未执行开启: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
      }

      const c = await createFamilyGroup(account, session.page);
      if (!c.ok) {
        await addHistory(account.id, { action: 'familysetup', ok: false, detail: `建组失败 ${c.state}: ${c.detail}` });
        keepAlive = this.keepOnError();
        return { ok: false, state: c.state, detail: `建组失败: ${c.detail}`, keepOpen: keepAlive };
      }

      const s = await enableOneSharing(account, session.page);
      const ok = c.ok && s.ok;
      // 重侦察家庭状态（成员+共享文案都回 details 拿）
      try {
        const { probeFamilyFast } = await import('./google/inspect.js');
        const fresh = await probeFamilyFast(session.page, { accountEmail: account.email });
        const merged = { ...(getAccount(account.id)?.inspect || {}), family: fresh, checkedAt: Date.now() };
        await patchAccount(account.id, { inspect: merged });
        logger.dim(`[${account.email}] 开启后重侦察: ${fresh.state} ${fresh.detail} sharing=${fresh.sharing ?? '?'}`);
      } catch (e) {
        logger.warn(`[${account.email}] 开启后重侦察失败（不影响结果）: ${e.message}`);
      }
      const detail = `建组=${c.state}（${c.detail}）| 共享=${s.state}（${s.detail}）`;
      await addHistory(account.id, { action: 'familysetup', ok, detail: detail.slice(0, 300) });
      keepAlive = ok || this.keepOnError();
      return { ok, detail, create: c.state, sharing: s.state, keepOpen: keepAlive };
    } finally {
      // 容器窗（session.profileOwner）永不自动关——共享工作台，只认显式 close
      // 母号窗永不自动关：用户要实时盯操作纠错，只认显式 close
    }
  }

  /**
   * 反重力授权：在已登录窗口里驱动 OAuth 同意页 → 截 localhost 回调 code
   * → 链式隧道换 refresh_token → 落账号 agy 字段。
   * 成功后留窗（与 login 一致：窗口是后续操作的工作台）。
   */
  async doAgAuth(account) {
    const { session, opened } = await this.ensureSession(account, 'agauth');
    let tempPage = null;
    try {
      const target = this.resolveSessionTarget(account);
      let authuser = null;
      if (target.container) {
        // 容器子号：优先 ListAccounts 协议 ~100ms 确认 Cookie 有效 + 拿准确 authuser；回落 scanless 取证
        const proto1 = await listBrowserAccountsProto(session.context, { allowNewTab: true }).catch(() => null);
        const hit1 = proto1?.ok ? proto1.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email)) : null;
        if (hit1 && Number.isSafeInteger(hit1.authuser)) {
          authuser = hit1.authuser;
        } else {
          const { verifyContainerAccount } = await import('./google/container-identity.js');
          const proof = !proto1?.ok
            ? await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null)
            : null;
          if (proof?.ok && Number.isSafeInteger(proof.authuser)) {
            authuser = proof.authuser;
          } else {
            const auth = await this.ensureLoggedIn(account, session, { fresh: !opened });
            if (!auth.ok) {
              return { ok: false, detail: `登录失败，未执行授权: ${auth.login?.detail || ''}`, keepOpen: true };
            }
            if (Number.isSafeInteger(auth.login?.authuser)) {
              authuser = auth.login.authuser;
            } else {
              const proto2 = await listBrowserAccountsProto(session.context, { allowNewTab: true }).catch(() => null);
              const hit2 = proto2?.ok ? proto2.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email)) : null;
              if (hit2 && Number.isSafeInteger(hit2.authuser)) authuser = hit2.authuser;
            }
          }
        }
        tempPage = await session.context.newPage().catch(() => null);
      } else {
        // 母号/独立号：先用零导航 cookie 指纹快检，免掉每次预刷 myaccount 的 5~8s 开销
        const quick = await probeLogin(session.page, session.context, { navigate: false });
        if (!quick.loggedIn) {
          const auth = await this.ensureLoggedIn(account, session);
          if (!auth.ok) {
            return { ok: false, detail: `登录失败，未执行授权: ${auth.login?.detail || ''}`, keepOpen: true };
          }
        }
      }

      const effProxy = effectiveProxyOf(account);
      const effAccount = !account.proxy && effProxy ? { ...account, proxy: effProxy } : account;
      const authPage = tempPage || session.page;
      let r = await authorizeAntigravity(effAccount, authPage, { authuser });
      // 若快检误判（旧 cookie 已失效落回输号页），自动补登并重跑一次
      if (!r.ok && r.needLogin && !target.container) {
        const auth = await this.ensureLoggedIn(account, session);
        if (!auth.ok) {
          return { ok: false, detail: `登录失败，未执行授权: ${auth.login?.detail || ''}`, keepOpen: true };
        }
        r = await authorizeAntigravity(effAccount, authPage, { authuser });
      }
      const prev = getAccount(account.id)?.agy || {};
      if (r.ok) {
        await patchAccount(account.id, {
          status: 'logged_in',
          statusDetail: r.detail,
          lastCheckAt: Date.now(),
          agy: {
            ...prev,
            refreshToken: r.refreshToken,
            authorizedAt: Date.now(),
            /* 重新授权成功：清掉「掉授权」标记（探测状态交下次 agprobe 落定） */
            state: prev.state === 'unauthorized' ? 'unknown' : prev.state || 'unknown',
            lastAuthStats: r.telemetry || null
          }
        });
      } else if (r.telemetry) {
        await patchAccount(account.id, { agy: { ...prev, lastAuthStats: r.telemetry } });
      }
      await addHistory(account.id, { action: 'agauth', ok: r.ok, detail: r.detail });
      return { ok: r.ok, detail: r.detail, telemetry: r.telemetry || null, keepOpen: true };
    } finally {
      // 容器里用完临时授权 tab 即收掉（保留至少 1 个存活 tab，容器窗本身常开）
      if (tempPage && typeof tempPage.isClosed === 'function' && !tempPage.isClosed()) {
        const liveTabs =
          typeof session?.context?.pages === 'function'
            ? session.context.pages().filter((p) => (typeof p?.isClosed === 'function' ? !p.isClosed() : true))
            : null;
        if (!liveTabs || liveTabs.length > 1) await tempPage.close().catch(() => {});
      }
    }
  }

  /** 反重力探测：授权账号专属；refresh→access→最小推理请求 + loadCodeAssist，原文捕捉 HTTP/网络错误。 */
  async doAgProbe(account) {
    if (!account?.agy?.refreshToken) {
      return { ok: false, detail: '未授权：先跑 agauth 拿 refresh token' };
    }
    // 池化后与浏览器同出口：个人代理 → 池容器代理 → 旧母号代理（仅无池归属兼容）
    const effProxy = effectiveProxyOf(account);
    const effAccount = !account.proxy && effProxy ? { ...account, proxy: effProxy } : account;
    if (!effAccount.proxy && !(config.proxy?.upstream)) {
      return { ok: false, detail: '账号无代理且无一级出口——探测会走直连，请先绑代理' };
    }
    /* 一次 refresh 喂两个探针——同任务内 access token 复用，省一发 ~3s 的链式隧道往返 */
    const { refreshAccessToken, isRtRevokedError } = await import('./google/antigravity.js');
    const tok = await refreshAccessToken(account.agy.refreshToken, effAccount).catch((e) => ({ ok: false, detail: String(e.message || e).slice(0, 160) }));
    const at = tok?.ok ? tok.accessToken : '';
    const un = await probeAntigravityUnlock(effAccount, { accessToken: at }).catch((e) => ({ state: 'unknown', detail: String(e.message || e).slice(0, 160) }));
    const r = await probeAntigravityRequest(effAccount, { project: un.project || '', accessToken: at });
    const prev = getAccount(account.id)?.agy || {};
    /* RT 被吊销 = 掉授权：打 agy.state='unauthorized'（伪状态 agy_unauthorized 可筛），
       需重跑授权恢复；与 banned/clean 区分——这是凭证层失效不是封号 */
    const rtDead = Boolean(tok?.rtRevoked) || isRtRevokedError(`${tok?.detail || ''} ${r.error || ''} ${r.detail || ''} ${un.detail || ''}`);
    const verifyFail = /verify your account|validation_required|further action is required|verify=/i.test(`${r.error || ''} ${r.detail || ''}`);
    /* 「no valid license」403 = 许可分层滞后信号，不是验证门（2026-12-14 用户裁决：
       m776bemz 实证——门已过的号卡在 license 授予，判解锁由后续探测收敛） */
    const licenseFail = /valid license|license of this product|没有.*许可/i.test(`${r.error || ''} ${r.detail || ''} ${un.detail || ''}`);
    const verified = Boolean(r.ok) || (un.state === 'unlocked' && !verifyFail) || (licenseFail && !verifyFail);
    const unEff = r.ok
      ? { ...un, state: 'unlocked', detail: un.detail || 'generateContent 成功（视为已解锁）' }
      : verifyFail
        ? { ...un, state: 'eligible', detail: `请求仍要求验证: ${r.error || r.detail}` }
        : licenseFail
          ? { ...un, state: 'unlocked', detail: `许可 403 判解锁（license 授予滞后，非验证门）: ${(r.error || r.detail || '').slice(0, 140)}` }
          : un;
    await patchAccount(account.id, {
      agy: {
        ...prev,
        state: rtDead ? 'unauthorized' : r.state || 'unknown',
        detail: rtDead ? '授权已失效（refresh_token 被 Google 吊销）——需重新跑授权' : r.detail,
        checkedAt: r.checkedAt,
        requestProbe: r,
        shell: verified
          ? { state: 'clean', detail: '反重力已解锁（云验证视为通过）', checkedAt: Date.now() }
          : prev.shell,
        unlock: { state: unEff.state || 'unknown', tier: unEff.tier || '', project: unEff.project || '', region: unEff.region || '', detail: unEff.detail || '', checkedAt: unEff.checkedAt || Date.now() }
      }
    });
    await addHistory(account.id, { action: 'agprobe', ok: r.ok, detail: `${r.state || 'unknown'}: ${r.detail} | 解锁=${unEff.state || 'unknown'}: ${unEff.detail || ''}` });
    return { ok: r.ok, state: r.state || 'unknown', unlock: unEff.state || 'unknown', detail: r.detail, unlockDetail: unEff.detail || '', probe: r };
  }

  /** 反重力额度查询：retrieveUserQuotaSummary（分组 5h/周窗口）+ retrieveUserQuota（按模型）。
      纯 Node 链式调用，进并行池；落盘 agy.quota 供行内提示与抽屉明细。 */
  async doAgQuota(account) {
    if (!account?.agy?.refreshToken) {
      return { ok: false, detail: '未授权：先跑 agauth 拿 refresh token' };
    }
    const effProxy = effectiveProxyOf(account);
    const effAccount = !account.proxy && effProxy ? { ...account, proxy: effProxy } : account;
    if (!effAccount.proxy && !(config.proxy?.upstream)) {
      return { ok: false, detail: '账号无代理且无一级出口——探测会走直连，请先绑代理' };
    }
    const { probeAntigravityQuota, isRtRevokedError } = await import('./google/antigravity.js');
    const r = await probeAntigravityQuota(effAccount);
    const prev = getAccount(account.id)?.agy || {};
    const rtDead = isRtRevokedError(r.detail);
    await patchAccount(account.id, {
      agy: {
        ...prev,
        quota: r,
        ...(rtDead ? { state: 'unauthorized', detail: '授权已失效（refresh_token 被 Google 吊销）——需重新跑授权' } : {})
      }
    });
    await addHistory(account.id, { action: 'agyquota', ok: r.ok, detail: r.detail });
    return { ok: r.ok, detail: r.detail, quota: r };
  }

  /* 自动代发 solver（2026-12-15 用户裁决：与手动扫码拆成两个按钮）——
     params.auto 显式触发时构造；返回 {submit, tick, claim, dead} 注入 doShellUnlock，
     手动路径 solver=null 与 API 零接触。smsSend.apiKey 即开关（点按钮=显式授权扣费），
     enabled/autoSend 不再参与判定。所有代发标识集中在本方法，doGcpUnlock/doShellUnlock
     源码保持无 SMS 依赖（test-qr-verdict 有断言钉死）。 */
  qrAutoSolver() {
    const cfg = config.smsSend || {};
    if (!String(cfg.apiKey || '').trim()) return null;
    const api = new LaoshiSms(cfg);
    const st = {
      task: null, nextPoll: 0, seq: 0, dead: '', note: '', qr: null,
      pollMs: Math.max(2000, Number(cfg.pollMs) || 3000)
    };
    const payload = () => ({ verifyUrl: st.qr?.qrUrl || '', qrImage: st.qr?.bytes?.toString('base64') || '' });
    /* 提交/重发：任务仍可重发就走 resend（不另扣次数），否则按新 request_no 新建。 */
    const submit = async (account, qr, refreshCount) => {
      if (st.dead || !qr) return;
      st.qr = qr;
      const t = st.task;
      const resendable = Boolean(t?.task_id && t.can_resend !== false && ['sent', 'rented'].includes(t.state)
        && (t.send_attempts || 0) < (t.max_send_attempts || 5));
      const r = resendable
        ? await api.resendTask(t.task_id, payload())
        : await api.createTask({ requestNo: `fg${account.id}r${refreshCount}s${++st.seq}`.slice(0, 63), ...payload() });
      const b = r?.body || {};
      if (r?.status === 200 && b.task_id) {
        st.task = b;
        st.nextPoll = Date.now() + st.pollMs;
        logger.dim(`  [${account.email}] 代发任务 ${b.task_id}（${resendable ? `重发 #${b.send_attempts}` : '新建'}）`);
      } else if (r?.status === 409 && b.error_code === 'task_in_progress') {
        st.nextPoll = Date.now() + 4000; // 上一发还在空中，不判死，下轮轮询自然推进
      } else {
        st.dead = `代发提交被拒（${b.error_code || `HTTP ${r?.status}`}）${b.customer_message ? `：${b.customer_message}` : ''}`;
      }
    };
    /* 轮询代发任务。返回 ''=继续等 / 'auto_pass' / 'auto_regen'(换码重发) / 'auto_dead'。 */
    const tick = async (account, refreshCount, refreshLimit) => {
      if (st.dead) return 'auto_dead';
      if (!st.task || Date.now() < st.nextPoll) return '';
      st.nextPoll = Date.now() + st.pollMs;
      const r = await api.getTask(st.task.task_id).catch(() => null);
      const t = r?.body;
      if (!t?.task_id) return ''; // 查询抖动不判死，下轮再看
      st.task = t;
      const attempts = t.send_attempts || 0;
      const cap = t.max_send_attempts || 5;
      const exhausted = attempts >= cap || t.can_resend === false;
      const stateLabel = { ready: '认码中', buying: '购次中', sending: '分配号码/发送中',
        sent: `短信已发(${attempts}/${cap})·等谷歌确认`, rented: '号码已分配·发送未成功' }[t.state] || t.state;
      const note = `自动代发：${stateLabel}${t.google_result && t.google_result !== 'waiting' ? ` · 谷歌=${t.google_result}` : ''}`;
      if (note !== st.note) {
        st.note = note;
        /* 进度回写只补仍在 manual_qr 的态——复核信号（manual_checking/unlocking）
           先行时绝不冲回等待态（2026-12-14 pendingCheck 同款坑）。 */
        const curSt = getAccount(account.id)?.agy?.shell?.state || '';
        if (curSt === 'manual_qr') {
          await this.markShellState(account, 'manual_qr', note, 'auto',
            { refresh: refreshCount, refreshLimit, qrUrl: st.qr?.qrUrl || '' }).catch(() => {});
        }
      }
      if (t.state === 'failed' || t.state === 'expired') {
        const recoverable = t.state === 'failed' && refreshCount < refreshLimit &&
          ['link_expired', 'link_unsupported', 'resolve_failed', 'send_unavailable'].includes(t.error_code);
        if (recoverable) return 'auto_regen';
        st.dead = `代发任务终止（${t.error_code || t.state}）${t.customer_message ? `：${t.customer_message}` : ''}`;
        return 'auto_dead';
      }
      if (['attempts_exhausted', 'number_expired'].includes(t.error_code)) {
        st.dead = `代发${t.error_code === 'attempts_exhausted' ? '发送次数已用尽（首发+重发共5次）' : '号码 24h 到期'}`;
        return 'auto_dead';
      }
      /* resend 撞 30s 冷却：短信实际未发出 → 当前码大概率仍有效，冷却过后直接重发；
         若 API 判 link_expired 再走换码。 */
      if (t.error_code === 'cooldown' && t.cooldown_until) {
        const wait = Date.parse(t.cooldown_until) - Date.now();
        if (wait > 0) { st.nextPoll = Date.now() + Math.min(wait + 800, 30_000); return ''; }
        const rr = await api.resendTask(t.task_id, payload()).catch(() => null);
        const rb = rr?.body || {};
        if (rr?.status === 200 && rb.task_id) { st.task = rb; return ''; }
        if (rb.error_code === 'link_expired' || rb.state === 'failed') return 'auto_regen';
        return '';
      }
      if (t.state === 'rented' && t.error_code === 'send_rejected') {
        if (exhausted) { st.dead = '运营商拒收且代发次数已用尽'; return 'auto_dead'; }
        return 'auto_regen';
      }
      const gr = t.google_result;
      if (gr === 'verified') return 'auto_pass';
      if (gr === 'failed' || gr === 'unknown') {
        if (exhausted) { st.dead = `谷歌${gr === 'failed' ? '未通过' : '未等到确认'}，代发次数已用尽`; return 'auto_dead'; }
        return 'auto_regen';
      }
      return '';
    };
    /* 扫码会话挂合成认领人「API代发」：扫码台显示已被认领不重复接单，
       渠道用户看不到这张卡；10 分钟租约覆盖轮询全程，任务终结 resolve 正常清账。 */
    const claim = (accountId) => qrSessionClaim(accountId, 'API代发', { leaseMs: 10 * 60_000 }).catch(() => {});
    return { submit, tick, claim, dead: () => st.dead };
  }

  /** 解锁GCP：必须先有反重力 RT；先探测，只有验证门/未解锁才走 Cloud Shell/QR；人工确认后最多复核探测 3 次。 */
  async doGcpUnlock(account, opts = {}) {
    /* params.auto=true = 「自动解锁」按钮：QR 出图即提交短信代发 API；
       缺省 = 「解锁 GCP」人工扫码台。solver=null 时路径与历史人工流逐字节相同。 */
    const solver = opts.auto ? this.qrAutoSolver() : null;
    if (opts.auto && !solver) {
      return { ok: false, detail: '自动代发未配置：先到设置页填短信代发 API Key' };
    }
    if (!account?.agy?.refreshToken) {
      return { ok: false, detail: '未授权：先跑反重力授权（agauth）拿 refresh token' };
    }
    /* 已解锁快跳（2026-12-10 用户裁决）：批量勾选混进已解锁号时直接返回成功，
       不打探测、不开窗。但处于验证流程中的状态（qr_failed/probe_failed 等）不跳——
       那说明上次没走完，允许重跑复核。 */
    const agy = account.agy || {};
    const shellSt = agy.shell?.state || '';
    const inVerifyFlow = ['verify', 'manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_failed', 'qr_unverified', 'probe_failed', 'sms_failed'].includes(shellSt);
    const proven = agy.unlock?.state === 'unlocked' || agy.requestProbe?.ok === true;
    if (proven && !inVerifyFlow) {
      const detail = `已解锁，跳过（unlock=${agy.unlock?.state || '-'}${agy.requestProbe?.ok ? ' · 最近探测成功' : ''}）`;
      await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
      return { ok: true, state: 'clean', detail, keepOpen: false };
    }
    const initialShellState = getAccount(account.id)?.agy?.shell?.state || '';
    const first = initialShellState === 'manual_confirmed' ? null : await this.doAgProbe(account);
    if (first?.ok) {
      const detail = `无需解锁：${first.detail} | 解锁=${first.unlock || 'unknown'}: ${first.unlockDetail || ''}`;
      await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
      return { ok: true, state: first.state || 'clean', detail, probe: first, keepOpen: false };
    }
    /* 探测判 unlock=unlocked（许可 403 等滞后信号已计入）——请求没通但门已过，
       不送验证链直接按解锁收场 */
    if (first?.unlock === 'unlocked') {
      const detail = `已解锁（${first.unlockDetail || '探测端证据'}），残留请求错误 ${first.detail || ''}`.slice(0, 220);
      await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
      return { ok: true, state: 'clean', detail, probe: first, keepOpen: false };
    }
    const evidence = `${first?.detail || ''} ${first?.probe?.error || ''}`.toLowerCase();
    const shellState = getAccount(account.id)?.agy?.shell?.state || '';
    const needsVerify =
      /verify your account|validation_required|further action is required|verify=/.test(evidence) ||
      first?.unlock === 'eligible' ||
      ['verify', 'manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_failed', 'qr_unverified', 'sms_failed'].includes(shellState);
    if (!needsVerify) {
      const detail = `探测失败但未见验证门（${first?.detail || '未知错误'}） | 解锁=${first?.unlock || 'unknown'}: ${first?.unlockDetail || ''}`;
      await addHistory(account.id, { action: 'gcpunlock', ok: false, detail });
      return { ok: false, state: first?.state || 'unknown', detail, probe: first, keepOpen: false };
    }

    const shell = shellState === 'manual_confirmed'
      ? { ok: false, state: 'manual_confirmed', detail: '沿用人工确认结果，直接复核探测', keepOpen: true, manual: true }
      : await this.doShellUnlock(account, { solver });
    const confirmed = Boolean(shell?.ok) || ['clean', 'manual_confirmed'].includes(shell?.state);
    if (!confirmed) {
      const detail = shell?.detail || 'Cloud Shell 未执行';
      await addHistory(account.id, { action: 'gcpunlock', ok: false, detail, state: shell?.state });
      return {
        ok: false,
        state: shell?.state || 'unknown',
        detail,
        keepOpen: shell?.keepOpen !== false,
        manual: Boolean(shell?.manual),
        shell,
        probe: first
      };
    }

    // 页面信号只表示待复核。结果只属于本次会话，换码、终止后晚到的结果不得记账。
    const qrSessionId = shell.state === 'manual_confirmed' && getAccount(account.id)?.agy?.shell?.qrSessionId;
    let outcome;
    try {
      outcome = await this.reviewGcpUnlock(account, shell, qrSessionId, solver);
      return outcome;
    } finally {
      // 等完整复核结束再结算，前几次未通过时仍可能拿到最终通过结果。
      if (qrSessionId) {
        /* outcome.ok 即判通过——「门消失判解锁」路径 API 探测仍 403（许可滞后），
           不因此抹掉扫码人的 confirmed（扫码动作确实过了门） */
        const verified = outcome?.ok === true;
        const failed = outcome?.qrVerdict === 'failed';
        const settled = await qrSessionResolve(account.id, {
          sessionId: qrSessionId, result: verified ? 'confirmed' : failed ? 'failed' : 'unverified',
          detail: verified ? '扫码后复核通过' : failed ? '扫码后最终复核未通过' : '复核未取得最终结果，未计入成功次数'
        });
        if (settled?.status === 'unverified' && (!outcome || outcome.state === 'qr_unverified')) {
          const current = getAccount(account.id)?.agy?.shell;
          if (current?.qrSessionId === qrSessionId || current?.state === 'clean') {
            await this.markShellState(account, 'qr_unverified', outcome?.detail || settled.detail, 'auto', { qrSessionId });
          }
        }
      }
    }
  }

  async reviewGcpUnlock(account, shell, qrSessionId, solver = null) {
    const probes = [];
    let probe = null;
    // 验证刚过 Google 侧生效有延迟：首探测前等 5s，每次失败后也等 5s 再探
    await sleep(5000);
    for (let i = 1; i <= 3; i++) {
      probe = await this.doAgProbe(account);
      probes.push(probe);
      if (probe?.ok) break;
      if (i < 3) await sleep(5000);
    }
    if (!probe?.ok) {
      const probeError = probe?.detail || probe?.probe?.error || '未知错误';
      /* 最终复核（2026-12-11 用户裁决）：3 连探测失败≠锁定——探测面本身会误报。
         重拉一次 gcp 验证门做权威判定：shell 页不再弹 Verify（判 clean）= 已解锁；
         再弹 QR = 真锁（操作者可在扫码台当场再扫一轮）。 */
      const retry = await this.doShellUnlock(account, { solver });
      if (retry?.ok || retry?.state === 'clean') {
        /* 门没再弹 ≠ API 放行（2026-12-14 rh7rmi7a 实证）：判 clean 必须终判再打一探测——
           doAgProbe 自己回写 requestProbe/unlock/shell，两边一致才算解锁；
           否则 shell=clean 与残留 403 并存，agyUnlockedOf 读成「已解锁但未解锁」的矛盾态。
           终探测仍 403 = Google 连环挑战没撤，诚实落盘：shell 记 clean（门确实没弹），
           账号维持未解锁，留给下一轮重拉/探测去收敛。 */
        await sleep(5000);
        const finalProbe = await this.doAgProbe(account);
        probes.push(finalProbe);
        if (finalProbe?.ok) {
          const detail = `复核探测 3 连败，重拉验证门未再弹 QR → 终探测通过，判已解锁 | ${retry?.detail || ''}`;
          await this.markShellState(account, 'clean', detail, 'auto').catch(() => {});
          await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
          return {
            ok: true, state: 'clean', detail,
            keepOpen: retry?.keepOpen !== false,
            shell: retry, probe: finalProbe, probeAttempts: probes
          };
        }
        const fpErr = String(finalProbe?.detail || finalProbe?.probe?.error || '未知错误').slice(0, 120);
        const requiresVerification = /verify your account|validation_required|further action is required|verify=/i.test(
          `${finalProbe?.detail || ''} ${finalProbe?.probe?.error || ''}`);
        const licenseErr = /valid license|license of this product|没有.*许可/i.test(fpErr);
        /* 验证门拉不出 = 门消失 = 验证已完成（2026-12-14 m776bemz 实证）——
           判通过的两条证据：探测端已见 unlocked 信号，或失败仅为「no valid license」403
           （许可滞后/分层信号，下一轮 agprobe 收敛）。网络/超时等无证据失败不落判通过，
           回 qr_unverified 等下轮；终探测仍喊 verify 的维持未解锁。 */
        if (finalProbe?.unlock === 'unlocked' || (!requiresVerification && licenseErr)) {
          const detail = `重拉验证门未再弹 QR（验证门消失=验证已完成）→ 判已解锁；API 残留非验证门错误：${fpErr}`;
          await this.markShellState(account, 'clean', detail, 'auto').catch(() => {});
          const prev = getAccount(account.id)?.agy || {};
          await patchAccount(account.id, {
            agy: { ...prev, unlock: { ...(prev.unlock || {}), state: 'unlocked', detail: `验证门已消失（重拉无 QR）判解锁；${fpErr}`, checkedAt: Date.now() } }
          }).catch(() => {});
          await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
          return {
            ok: true, state: 'clean', detail,
            keepOpen: retry?.keepOpen !== false,
            shell: retry, probe: finalProbe, probeAttempts: probes
          };
        }
        if (qrSessionId && !requiresVerification) {
          const detail = '最终复核未取得明确的验证结果，请核对账号状态';
          await addHistory(account.id, { action: 'gcpunlock', ok: false, state:'qr_unverified', detail });
          return { ok:false, state:'qr_unverified', detail, keepOpen:true, shell:retry, probe:finalProbe, probeAttempts:probes };
        }
        const detail = `复核探测 3 连败，重拉验证门未再弹 QR——但终探测仍要求验证：${fpErr}（shell=clean 但 API 仍喊 verify，维持未解锁）`;
        await this.markShellState(account, 'clean', `重拉验证门未再弹（shell=clean）；API 探测仍要求验证：${fpErr}`, 'auto').catch(() => {});
        await addHistory(account.id, { action: 'gcpunlock', ok: false, detail });
        return {
          ok: false, state: 'probe_failed', qrVerdict: 'failed', detail,
          keepOpen: retry?.keepOpen !== false,
          shell: retry, probe: finalProbe, probeAttempts: probes
        };
      }
      if (retry?.state === 'manual_confirmed') {
        /* 兜底门又弹了 QR 且操作者已扫完——不判负，回 manual_confirmed 交下次复核 */
        const detail = '复核探测 3 次未通过，新一轮扫码结果待复核';
        await addHistory(account.id, { action: 'gcpunlock', ok: false, detail });
        return {
          ok: false, state: 'manual_confirmed', detail,
          keepOpen: retry?.keepOpen !== false,
          manual: true, shell: retry, probe, probeAttempts: probes
        };
      }
      const retryState = retry?.state || 'unknown';
      if (['qr_unverified','qr_error'].includes(retryState)) return retry;
      const detail = `复核探测 3 连败，重拉验证${retryState === 'qr_failed' ? '再弹 QR 仍未通过' : `未通过（${retryState}）`}：${retry?.detail || probeError}`;
      const prev = getAccount(account.id)?.agy || {};
      await patchAccount(account.id, {
        agy: {
          ...prev,
          shell: {
            /* TOS 禁用按真身落盘，其余终局负向统一 probe_failed */
            state: retryState === 'disabled' ? 'disabled' : 'probe_failed',
            detail,
            checkedAt: Date.now(),
            source: 'auto'
          }
        }
      });
      await addHistory(account.id, { action: 'gcpunlock', ok: false, detail });
      return {
        ok: false,
        state: retryState === 'disabled' ? 'disabled' : 'probe_failed',
        detail,
        keepOpen: retry?.keepOpen !== false,
        manual: Boolean(retry?.manual),
        shell: retry,
        probe,
        probeAttempts: probes
      };
    }

    const detail = `${shell?.detail || '验证已确认'} | 复核探测通过（${probes.length}/3）：${probe?.detail || '请求成功'}${probe?.unlockDetail ? ` | 解锁=${probe.unlock || 'unknown'}: ${probe.unlockDetail}` : ''}`;
    await addHistory(account.id, { action: 'gcpunlock', ok: true, detail });
    return {
      ok: true,
      state: probe?.state || shell?.state || 'clean',
      detail,
      keepOpen: shell?.keepOpen !== false,
      manual: Boolean(shell?.manual),
      shell,
      probe,
      probeAttempts: probes
    };
  }

  /**
   * Cloud Shell 云检测（免 OAuth 的账号健康探针）：cookie 态访问
   * shell.cloud.google.com 判三态——disabled(Google 云服务级 TOS 封禁)
   * / verify(风控待验证，即"未解锁"的弹验证门) / clean(正常)。
   * 与反重力封禁是不同旗标但强相关（TOS 旗标常覆盖多个消费者云服务）；
   * 判不出 onboarding 状态——loadCodeAssist 有独立探针函数但当前动作未挂 UI。
   * 子号走容器窗 + authuser 寻址；母号/独立号走自己的窗。
   */
  async doCloudCheck(account) {
    const { session, opened } = await this.ensureSession(account, 'probe');
    let keepAlive = false;
    try {
      /* RT 协议路径实证死亡（2026-12-11 校准）：公开 Cloud Shell API 要求 GCP 项目
         启用服务，消费号无项目恒定 403——shell-probe.js 保留备查但不接线 */
      const target = this.resolveSessionTarget(account);
      let url = 'https://shell.cloud.google.com/?hl=en';
      if (target.container) {
        // scanless 槽位取证（废扫描）
        const { verifyContainerAccount } = await import('./google/container-identity.js');
        const proof = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
        if (!proof?.ok || !Number.isSafeInteger(proof.authuser)) {
          return { ok: false, detail: '不在容器会话（scanless 单导航复核），无法以本号身份访问', keepOpen: keepAlive };
        }
        url += `&authuser=${proof.authuser}`;
      }
      /* 移动身份在点 Verify 之前武装（route 层 = 插件 DNR 的等价物）：
         服务端签发挑战会话时按首请求身份绑定分支——桌面 UA 锁死 QR，
         移动 UA 才会发 selection/SMS 分支。事后改头救不了锁死的状态机。 */
      const { armMobileUaRoute, disarmMobileUaRoute } = await import('./google/qr-downgrade.js');
      await armMobileUaRoute(session.context, { log: (m) => logger.dim(m) }).catch(() => {});
      const page = await this.workPage(session, !opened);
      /* Emulation 是 per-page 的：workPage 拿到的可能是新 tab，必须显式补一次，
         否则这条 tab 仍以桌面身份发首请求（挑战分支就按桌面签发了）。 */
      await session.context.__mobileUaApply?.(page)?.catch?.(() => {});
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      // 状态文案（disabled/verify）是 JS 后渲染的，必须等
      await sleep(8000);
      const state = classifyCloudShellPage(page.url(), await pageText(page).catch(() => ''));
      const detailMap = {
        clean: 'Cloud Shell 正常（无验证门/无禁用）',
        verify: '弹验证门：Google 要求补充验证（未解锁/风控中）',
        disabled: 'Google 云服务已被 TOS 禁用——反重力大概率同旗标封禁',
        unknown: '页面无法归类（证据不足）'
      };
      const detail = detailMap[state] || state;
      const prev = getAccount(account.id)?.agy || {};
      await patchAccount(account.id, { agy: { ...prev, shell: { state, detail, checkedAt: Date.now() } } });
      await addHistory(account.id, { action: 'cloudcheck', ok: state !== 'unknown', detail: `${state}: ${detail}` });
      return { ok: true, state, detail, keepOpen: keepAlive };
    } catch (e) {
      return { ok: false, detail: String(e.message || e).slice(0, 140), keepOpen: keepAlive };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
      /* 但移动身份必须收：doCloudCheck 只借它「以移动身份看一眼是否还弹验证门」，
         武装会作用在 context 上，不收就会让同容器后续的 login/family/payments
         全部顶着 iPad UA 跑——Windows 环境配 Safari 身份是自相矛盾的指纹。 */
      const { disarmMobileUaRoute } = await import('./google/qr-downgrade.js');
      await disarmMobileUaRoute(session.context).catch(() => {});
    }
  }

  /**
   * Cloud Shell 解锁（子号专属）：shell 页 → 撞 Verify 验证门 →
   * QR 挑战页直跳 /challenge/iap?idv_xdevice=1（原生 SMS 收码页，
   * 比 modacintro RPC 链可靠——实测验证）→ smsbower UK 号码收码提交 → 回壳复核。
   * 验证门点了 Verify 会开新 tab 落在 challenge/iap/qrcode。
   */
  qrDeliveries = new Map();

  qrDeliveryInfo(id) {
    const delivery = this.qrDeliveries.get(id);
    return delivery && !delivery.finished ? {startedAt:delivery.startedAt, retrying:!!delivery.retrying} : null;
  }

  async doShellUnlock(account, opts = {}) {
    /* 门禁已回滚（2026-12-11）：RT 协议复核实证死路（消费号无 GCP 项目，
       公开 API 恒定 403）——授权前置失去依据，恢复任意时刻可跑 */
    /* opts.solver = 自动代发解算器（gcpunlock params.auto 注入）；null = 纯人工扫码。 */
    const solver = opts?.solver || null;
    const beginDelivery = startedAt => {
      const wait = new QrDelivery(startedAt, () => logger.dim(`[${account.id}] 出码等待 60 秒，重试读取当前结果`));
      this.qrDeliveries.set(account.id, wait);
      return wait;
    };
    let delivery = beginDelivery();
    let session, opened;
    const keepAlive = true;
    let gateTab = null, target;
    try {
      ({session, opened} = await delivery.guard(this.ensureSession(account, 'shellunlock')));
      target = this.resolveSessionTarget(account);
      // 共享窗口中不能凭页面年龄判断归属，只允许独立窗口清理旧页。
      if (!target.container) await delivery.guard(this.sweepStaleChallengeTabs(session.context, { keep: [session.page] }));
      let url = 'https://shell.cloud.google.com/?hl=en';
      if (target.container) {
        // scanless 槽位取证（废扫描）
        const { verifyContainerAccount } = await import('./google/container-identity.js');
        const proof = await delivery.guard(verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null));
        if (!proof?.ok || !Number.isSafeInteger(proof.authuser)) {
          return { ok: false, detail: '不在容器会话（scanless 单导航复核），无法以本号身份访问', keepOpen: keepAlive };
        }
        url += `&authuser=${proof.authuser}`;
      }
      /* 移动身份必须在打开 shell 页之前武装（route 层 = 插件 DNR 的等价物）。
         服务端在签发 Cloud Shell 挑战会话的瞬间，就按「首请求身份」把状态机绑死分支：
         桌面 UA → QR 分支；移动 UA → uplevelingstep/selection（带 SMS 选项）。
         doCloudCheck 与容器人工流（runContainerStep）都已这么接，只有本函数此前漏了——
         于是母号/独立号点 Verify 后照样落 QR，而且降级后 selection 页仍是桌面 UA，
         压根没有 SMS 选项可点（这就是「武装成功也过不去」的真正断点）。 */
      /* 人工扫码模式：绝不武装移动 UA——服务端按首请求身份分发分支，
         移动 UA 直发 SMS/selection 跳过 QR（本次事故根因），桌面 UA 才发 QR */
      /* 池容器并行（2026-12-10）：同池多号并发 shellunlock 各拿独立 gate tab——
         workPage 在窗口已开时会回落到共享 session.page，多号同导航互踩。 */
      const page = await delivery.guard(target.container
        ? session.context.newPage()
        : this.workPage(session, !opened));
      gateTab = target.container && page !== session.page ? page : null;
      await delivery.guard(session.context.__mobileUaApply?.(page)?.catch?.(() => {}));
      await delivery.guard(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {}));
      /* ToS/provisioning 阶段文案噪声大，等终态门出现。
         关键：welcome/ToS 页（I agree…Start Cloud Shell）与 provisioning（Cloud Shell is loading）
         都会被 classifyCloudShellPage 判成 clean——验证门只在 Start→provisioning 之后才出现，
         必须先推进流程再等终态，绝不能在这些中间态上宣布「已解锁」。
         返回 {go:true,pages,tls}（Verify 已点+点击前快照）或终态 {state,detail}——
         初次进入与「换一张」共用（2026-12-14 换码=关旧页重拉整流程裁决）。 */
      const driveGateToVerify = async (pg) => {
        let pushedStart = false;
        for (let i = 0; i < 14; i++) {
          await sleep(5000);
          delivery.check();
          const txt = await pageText(pg).catch(() => '');
          delivery.check();
          // 1) Verify 门（最高优先，晚出现）
          const vb = pg.locator('button:has-text("Verify"), [role="button"]:has-text("Verify"), a:has-text("Verify")').first();
          if (await vb.isVisible({ timeout: 1200 }).catch(() => false)) {
            delivery.check();
            const pages = new Set(session.context.pages());
            const tls = new Set(session.context.pages().map((p) => p.url().match(/[?&]TL=([^&]+)/)?.[1]).filter(Boolean));
            await vb.click().catch(() => {});
            return { go: true, pages, tls };
          }
          // 2) 终态负向：TOS 禁用
          if (/has been disabled for your account|disabled due to|session was terminated|violation of (our|the) terms/i.test(txt)) {
            return { state: 'disabled' };
          }
          // 3) 中间态推进：welcome/ToS → 勾同意框 → Start 点亮后点击；provisioning → 继续等
          const startBtn = pg.locator('button:has-text("Start Cloud Shell"), [role="button"]:has-text("Start Cloud Shell")').first();
          if (/I agree that my use|Start Cloud Shell/i.test(txt) && (await startBtn.isVisible({ timeout: 800 }).catch(() => false))) {
            /* ToS 复选框未勾时 Start 是 disabled——盲点无效且永远不会推进。
               顺序：勾同意框（原生 input 或 material 组件）→ 回读勾选态 → 等 Start 点亮 → 点击。
               pushedStart 只在真正点出去时才置真，否则 loop 会把 disabled 点击当成功。 */
            delivery.check();
            const agree = await pg.evaluate(() => {
              const boxes = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')].filter((el) => el.getClientRects().length);
              const isOn = (el) => el.checked === true || el.getAttribute('aria-checked') === 'true' || el.classList.contains('mat-checkbox-checked') || el.closest('.mat-checkbox-checked');
              const box = boxes.find((el) => !isOn(el)) || boxes[0];
              if (!box) return { found: false, checked: true }; // 无框=不需要同意（旧版页）
              if (isOn(box)) return { found: true, checked: true };
              box.click();
              if (isOn(box)) return { found: true, checked: true };
              // input 被 material 遮盖：改点关联 label / 组件容器
              const host = (box.id && document.querySelector(`label[for="${CSS.escape(box.id)}"]`)) || box.closest('label') || box.closest('mat-checkbox, .mat-checkbox, [class*="checkbox"]');
              if (host) host.click();
              return { found: true, checked: Boolean(isOn(box)) };
            }).catch(() => ({ found: false, checked: false, error: true }));
            if (!agree.checked) logger.dim(`  同意框勾选未果（found=${agree.found}），下轮重试`);
            await sleep(900);
            const enabled = await startBtn.isEnabled({ timeout: 3500 }).catch(() => false);
            if (agree.checked && enabled) {
              delivery.check();
              await startBtn.click().catch(() => {});
              pushedStart = true;
              logger.dim('  已勾选同意并点 Start Cloud Shell，等 provisioning/终态');
            } else {
              logger.dim(`  Start 未就绪（同意=${agree.checked} 按钮点亮=${enabled}），下轮重试`);
            }
            continue;
          }
          if (/cloud shell is loading|provisioning|正在加载/i.test(txt)) continue;
          // 4) 过了 provisioning 且无门无欢迎文案 → 干净（要求已经点过 Start 或首轮即无 welcome）
          if (/cloud shell/i.test(txt) && /shell\.cloud\.google\.com/i.test(pg.url())) {
            return { state: 'clean', detail: pushedStart ? 'Start 后无验证门，已解锁' : '无需验证，已解锁' };
          }
        }
        return { state: 'unknown', detail: '未出现 Verify 门也未判定干净（provisioning 超时）' };
      };
      const drv = await delivery.guard(driveGateToVerify(page));
      if (!drv.go) {
        if (drv.state === 'disabled') {
          await this.markShellState(account, 'disabled', 'Google 云服务 TOS 禁用');
          return { ok: false, state: 'disabled', detail: '云服务已被 TOS 禁用', keepOpen: keepAlive };
        }
        if (drv.state === 'clean') {
          logger.dim('  shell 已过 provisioning 无验证门，判干净');
          await this.markShellState(account, 'clean', 'Cloud Shell 无验证门（provisioning 后直入）');
          return { ok: true, state: 'clean', detail: drv.detail, keepOpen: keepAlive };
        }
        throw Object.assign(new Error('等待验证页超时'), {code:'QR_NO_IMAGE'});
      }
      const gatePages = drv.pages;
      const gateTls = drv.tls;

      /* 人工扫码模式（2026-12-10 用户裁决）：降级链整体废弃——协议变异太快，
         consent SPA 化后 rid 无公开提取面，自动化追不上。QR 页出现即停手，
         用户手动扫码完成验证，浏览器保持常开。 */
      logger.step('  Verify 已点，等挑战 tab…');
      const chPage = await delivery.guard(waitChallengeTab(session.context, { excludePages: gatePages, preTls: gateTls, gate:gateTab, timeoutMs: 30000 }));
      if (!chPage) throw Object.assign(new Error('验证页未出现'), {code:'QR_NO_IMAGE'});
      this.claimChallenge(session.context, chPage, account.id);
      // 出码后停止计时，仅接受操作员主动换码。
      const fs = await import('node:fs');
      const path = await import('node:path');
      const qrDir = path.join(process.cwd(), 'data', 'qr');
      fs.mkdirSync(qrDir, { recursive: true });
      const qrPath = path.join(qrDir, `${account.id}.png`);
      // 不将空白整页截图视为成功出码。
      const shot = async (pg) => {
        // Read into memory. A timed-out read must never publish a late file.
        const current = delivery;
        let grab = null;
        /* 450ms×30 ≈ 原 15s 预算不变、粒度加倍（2026-12-14 换码提速） */
        for (let i = 0; i < 30; i++) {
          current.check();
          grab = await pg.evaluate(async () => {
            const els = [...document.querySelectorAll('img, canvas')]
              .filter((el) => (el.clientWidth || el.width || 0) >= 80 && (el.clientHeight || el.height || 0) >= 80)
              .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight));
            if (!els.length) return null;
            let best = els[0];
            let payload = '';
            if ('BarcodeDetector' in window) {
              try {
                const det = new BarcodeDetector({ formats: ['qr_code'] });
                for (const el of els.slice(0, 5)) {
                  try {
                    const c = document.createElement('canvas');
                    c.width = el.naturalWidth || el.width || el.clientWidth || 300;
                    c.height = el.naturalHeight || el.height || el.clientHeight || 300;
                    const x = c.getContext('2d');
                    x.fillStyle = '#fff';
                    x.fillRect(0, 0, c.width, c.height);
                    x.drawImage(el, 0, 0, c.width, c.height);
                    const codes = await det.detect(c);
                    if (codes?.length && codes[0].rawValue) { best = el; payload = codes[0].rawValue; break; }
                  } catch { /* 单元素失败继续 */ }
                }
              } catch { /* BarcodeDetector 不可用 */ }
            }
            best.setAttribute('data-foogle-qr', '1');
            if (best.tagName === 'CANVAS') {
              try { return { data: best.toDataURL('image/png'), mime: 'image/png', payload }; } catch { /* 继续走 src/元素截图 */ }
            }
            const src = best.currentSrc || best.src || '';
            if (src.startsWith('data:image')) return { data: src, mime: (src.match(/^data:([^;]+)/) || [])[1] || 'image/png', payload };
            if (/^(https?:|blob:)/.test(src)) {
              try {
                const r = await fetch(src, { credentials: 'include' });
                const b = await r.blob();
                const u8 = new Uint8Array(await b.arrayBuffer());
                let bin = '';
                for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
                return { data: `data:${b.type || 'image/png'};base64,${btoa(bin)}`, mime: b.type || 'image/png', payload };
              } catch { /* 原图 fetch 失败走元素截图 */ }
            }
            return { element: true, payload };
          }).catch(() => null);
          if (grab) break;
          await sleep(450);
        }
        current.check();
        let bytes;
        if (grab?.data) bytes = Buffer.from(grab.data.split(',')[1] || '', 'base64');
        else if (grab?.element) {
          const el = await pg.$('[data-foogle-qr="1"]').catch(() => null);
          if (el) bytes = await el.screenshot().catch(() => null);
        }
        return bytes?.length ? {bytes, qrUrl: grab?.payload || '', mime: grab?.mime || 'image/png'} : null;
      };
      const receiveImage = async pg => {
        fs.rmSync(qrPath, {force:true});
        const image = await delivery.receive(() => shot(pg));
        delivery.check();
        if (pg.isClosed()) throw Object.assign(new Error('验证页面已关闭'), {code:'QR_CANCELLED'});
        fs.writeFileSync(qrPath, image.bytes);
        delivery.finish();
        return image;
      };
      const gatePage = page;
      let curCh = chPage;
      let refreshCount = 0;
      const setManualQr = async (detail, extra = {}) => {
        // 新会话在库锁内读取有效认领，不能沿用换码前的旧归属。
        await this.markShellState(account, 'manual_qr', detail, 'auto', {
          refresh: refreshCount,
          refreshLimit: QR_REFRESH_LIMIT,
          ...extra
        }).catch(() => {});
        // 产码即开新扫码会话（ScanSession）+ 入队：扫码台页面据 /api/qr-queue 消费。
        // 认领人随码继承——确认无效回炉/换新后操作员不用重新认领（2026-12-14 v2）。
        await qrSessionOpen(account, {refreshIdx:refreshCount});
        // 自动模式给会话挂合成认领人：扫码台显示已被认领不重复接单。
        if (solver) await solver.claim(account.id);
        this.qrPush(account.id);
        /* 人工等待不占并发槽：manual_qr 是等人扫码的空等态（可挂数小时），
           进此态即释放并发配额——busy/容器锁保留（会话占用未解除，同账号
           重复提交仍被去重）。扫码后的收尾是秒级有界工作，短暂超额无害，
           故槽位放掉不收回。 */
        this.releaseSlot(account.id);
      };
      const closeChallenge = async () => {
        await this.closeOwnedChallenge(curCh, account.id);
      };
      const finishClean = async (detail) => {
        logger.step(`  [${account.email}] ${detail}`);
        await this.markShellState(account, 'clean', detail, 'auto').catch(() => {});
        await addHistory(account.id, { action: 'shellunlock', ok: true, detail });
        // 换码时无需再验证，不能据此把上张码记给扫码人。
        await qrSessionResolve(account.id, { result: 'expired', detail: '无需继续扫码，旧码已结束' }).catch(() => {});
        fs.unlink(qrPath, () => {});
        await closeChallenge();
        return { ok: true, state: 'clean', detail, keepOpen: keepAlive };
      };
      const finishFailed = async (state, detail, via = '') => {
        await this.markShellState(account, state, detail, 'auto').catch(() => {});
        await addHistory(account.id, { action: 'shellunlock', ok: false, detail });
        /* 终局入账：扫码会话判负（owner 从 session 取，不用回读 shell.scanOwner） */
        await qrSessionResolve(account.id, { result: via === 'scan_closed' ? 'aborted' : 'failed', via, detail: String(detail || '').slice(0, 140) }).catch(() => {});
        fs.unlink(qrPath, () => {});
        await closeChallenge();
        return { ok: false, state, detail, keepOpen: keepAlive, manual: true };
      };
      /* 换码 = 全量重拉（2026-12-14 用户裁决）：不信旧 gate 的 Verify 态——
         ① 先关旧挑战页 ② gate 页重导航回 shell 首页（等效关旧 gate 开新 gate，tab 数不增）
         ③ 重走 provisioning→Verify→挑战页完整流程。终态直出 clean/disabled。 */
      const regenQr = async (reason) => {
        await delivery.guard(closeChallenge());
        if (!target.container) await delivery.guard(this.sweepStaleChallengeTabs(session.context, { keep: [session.page, gatePage] }));
        await delivery.guard(gatePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {}));
        const drv = await delivery.guard(driveGateToVerify(gatePage));
        if (!drv.go) {
          if (drv.state === 'clean') return { ok: false, state: 'clean', error: drv.detail };
          if (drv.state === 'disabled') return { ok: false, state: 'disabled', error: 'Google 云服务 TOS 禁用' };
          return { ok: false, error: `重拉未出 Verify 门：${drv.detail || drv.state}` };
        }
        const fresh = await delivery.guard(waitChallengeTab(session.context, { excludePages: drv.pages, preTls: drv.tls, gate:gateTab, timeoutMs: 20000 }));
        if (!fresh) return { ok: false, error: '未拿到新的验证挑战页' };
        curCh = fresh;
        this.claimChallenge(session.context, fresh, account.id);
        refreshCount += 1;
        await delivery.guard(curCh.bringToFront().catch(() => {}));
        const freshQr = await receiveImage(curCh);
        /* Verify 一次点击产 2 个新页（2026-12-14 用户实证）：QR 挑战页 + shell.console
           中间页。drv.pages=点击前全量快照：除 fresh/gate 外按 opener 血缘收本次
           点击开出的其余新生 tab；并发 job 的新 tab opener 是它家页，不误伤。 */
        for (const p of session.context.pages()) {
          if (p === curCh || p === gatePage || p.isClosed() || drv.pages.has(p)) continue;
          const op = await p.opener().catch(() => null);
          if ((op === gatePage || op === curCh) && !this.qrChallengeTabs.has(p)) await p.close().catch(() => {});
        }
        if (!target.container) await this.sweepStaleChallengeTabs(session.context, { keep: [session.page, gatePage, curCh] });
        /* 重拉途中被外部终止（操作员「终止」/stale 清扫已改终态）→ 别用 manual_qr
           复活它，刚拉的新挑战页一起收掉退出 */
        const curSt = getAccount(account.id)?.agy?.shell?.state || '';
        if (curSt !== 'manual_qr' && curSt !== 'manual_checking') {
          await closeChallenge();
          return { ok: false, aborted: true, error: '换新途中已被外部终止' };
        }
        logger.dim(`  QR 已换新（${refreshCount}/${QR_REFRESH_LIMIT}）${reason ? ` ${reason}` : ''}`);
        await setManualQr(`QR 已换新 ${refreshCount}/${QR_REFRESH_LIMIT}——请继续扫码`, { qrUrl: freshQr.qrUrl, qrMime: freshQr.mime });
        if (solver) await solver.submit(account, freshQr, refreshCount);
        return { ok: true };
      };
      // 记录用户实际看见的进度。语言切换、排版换行都不代表完成。
      const showsProgress = text => /\bunlocking\b/i.test(text) ||
        /正在解[锁鎖](?:访问|訪問|存取)[权權]限/.test(text.replace(/[\s\u200b-\u200d]/g, ''));
      /* Google 明确拒收页 = 终局判负（2026-12-14 实证）：扫码后跳「请尝试换部设备
         或换个电话号码进行验证」+「用于验证的次数过多」+「换部设备试试」——
         这不是「未核实」，是本码作废：设备/号码验证额度耗尽，重扫同码没意义。 */
      const showsReject = (raw) => {
        const text = String(raw || '').replace(/[\s\u200b-\u200d]/g, '');
        return /换[部台]设备|换个电话号码|换部设备试试|用于验证的次数[过太]多|验证次数[过太]多/.test(text)
          || /try (a |another )?different (device|phone)|used for verification too many|too many verification attempts/i.test(text);
      };
      const rejectFail = () => finishFailed('qr_failed',
        '验证被拒：Google 提示扫码设备/电话号码用于验证的次数过多——本码作废，需换设备或换手机号重扫', 'scan_rejected');
      // 观察到页面变化不代表扫码成功。
      const waitForManual = async () => {
        /* 无倒计时、无自动换新——手动「换一张」打 refreshRequested 旗标立即响应，
           其余时间一直等到页面信号或人工动作为止。 */
        let chBase = '';
        while (true) {
          const sh = getAccount(account.id)?.agy?.shell || {};
          if (sh.state !== 'manual_qr') return sh.state || '';
          if (gatePage?.isClosed?.()) return 'browser_closed';
          if (curCh?.isClosed?.()) return 'scan_closed';
          const u = curCh.url();
          if (!chBase) chBase = u;
          else if (u && u !== chBase && !u.startsWith('about:')) {
            chBase = u;
            return 'scan_nav';
          }
          /* 旗标先查（本地读零成本）再跑 pageText 重 evaluate——「换一张」拾取不吃
             evaluate 耗时；tick 900ms（2026-12-14 换码提速，原 1500）。 */
          if (sh.refreshRequested) return 'refresh_now';
          const auto = solver ? await solver.tick(account, refreshCount, QR_REFRESH_LIMIT) : '';
          if (auto) return auto;
          const ct = await pageText(curCh).catch(() => '');
          if (showsReject(ct)) return 'scan_rejected';
          if (showsProgress(ct)) return 'scan_unlocking';
          await sleep(900);
        }
      };
      const pageClosed = () => !curCh || curCh.isClosed() || gatePage?.isClosed?.();
      const interrupted = () => finishFailed('qr_failed', '验证页面已关闭，扫码中断，未计入成功次数', 'scan_closed');
      const confirmScanned = async (origin) => {
        if (origin === 'scan_closed' || pageClosed()) return interrupted();
        /* 等待期已捕到拒收页——文本实证在前，直通判负不再走复核 */
        if (origin === 'scan_rejected') return rejectFail();
        const who = origin === 'manual_checking' ? '人工确认扫码'
          : origin === 'auto_pass' ? '自动代发已确认'
          : `扫码信号(${origin === 'scan_unlocking' ? '解锁进度' : '验证页跳转'})`;
        /* 复核态即刻落库——/qrc 卡片与 /qr/:id 页靠 manual_checking 给出「系统正在复核」反馈；
           否则自动信号复核的窗口里扫码侧仍是陈旧「等待扫码」（2026-12-14 反馈断点修复）。 */
        const prevSh = getAccount(account.id)?.agy?.shell || {};
        const ownerKeep = prevSh.scanOwner ? { scanOwner: prevSh.scanOwner } : {};
        const srcKind = origin === 'manual_checking' ? 'manual' : 'auto';
        await this.markShellState(account, 'manual_checking', `${who}：等待解锁信号…`, srcKind, {
          refresh: refreshCount,
          refreshLimit: QR_REFRESH_LIMIT,
          ...ownerKeep
        }).catch(() => {});
        const pending = await qrSessionVerifying(account.id, origin);
        if (!pending) return finishFailed('qr_failed', '扫码会话已失效，未计入成功次数');
        const unverified = async (detail, via = '') => {
          const result = await qrSessionResolve(account.id, { sessionId: pending.id, result: 'unverified', detail, via });
          if (!result) return 'aborted';
          // 交给用户核对，保留其页面。claimChallenge 的 close 监听负责释放记录。
          if (curCh && !curCh.isClosed() && this.qrChallengeTabs.get(curCh) === account.id) this.qrChallengeTabs.set(curCh, null);
          await this.markShellState(account, 'qr_unverified', detail, 'auto', { qrSessionId: pending.id });
          await addHistory(account.id, { action: 'shellunlock', state:'qr_unverified', ok:false, detail });
          fs.unlink(qrPath, () => {});
          return { ok:false, state:'qr_unverified', detail, manual:true, keepOpen:true };
        };
        const inFlight = (st) => ['manual_checking', 'unlocking', 'manual_qr'].includes(st);
        // 仅跳转、人工点击或关页均不能证明扫码完成。
        let unlocking = origin === 'scan_unlocking' || origin === 'auto_pass';
        if (!unlocking) {
          const dl = Date.now() + 10_000;
          let navBase = curCh.url();
          let navMoved = false;
          while (Date.now() < dl) {
            const st = getAccount(account.id)?.agy?.shell?.state || '';
            if (!inFlight(st)) return 'aborted';
            if (pageClosed()) return interrupted();
            const text = await pageText(curCh).catch(() => '');
            if (pageClosed()) return interrupted();
            if (showsReject(text)) return rejectFail();
            if (showsProgress(text)) { unlocking = true; break; }
            const u = curCh.url() || '';
            /* 跳走不等于完成——目标很可能就是 unlocking 页本身，记下「动过」继续等文案 */
            if (u && navBase && u !== navBase && !u.startsWith('about:')) { navMoved = true; navBase = u; }
            if (origin === 'manual_checking') {
              const left = Math.max(0, Math.ceil((dl - Date.now()) / 1000));
              await this.markShellState(account, 'manual_checking', `${who}：检查中…${left}s（等待页面解锁跳转）`, srcKind, {
                refresh: refreshCount, refreshLimit: QR_REFRESH_LIMIT, ...ownerKeep
              }).catch(() => {});
            }
            await sleep(1200);
          }
          if (pageClosed()) return interrupted();
          if (!unlocking) {
            if (origin === 'manual_checking' && !navMoved) {
              /* 人工确认：10s 内页面纹丝不动（没跳走也没 unlocking）= 码大概率已过期
                 → rejected 回等待位引导换新重扫 */
              await qrSessionResolve(account.id, { result: 'rejected', via: origin, detail: `${who}后 10s 未检出解锁跳转——码可能已过期` }).catch(() => {});
              await setManualQr('确认后 10s 未检测到解锁跳转——码大概率已过期，请点「换一张」换新码再扫');
              return 'retry';
            }
            return unverified('只记录到页面跳转，结果未核实，请查看浏览器');
          }
        }
        // 读取异常和空白页不作完成证据。进度文案消失只能进入待复核。
        const lostProgress = () => unverified('已观察到解锁中，随后页面关闭，最终结果未核实', 'scan_closed');
        {
          let pageDone = false;
          let navBase = curCh.url() || '';
          if (!await qrSessionVerifying(account.id, '', { sessionId:pending.id, phase:'progress' })) return 'aborted';
          await this.markShellState(account, 'unlocking', `${who}：解锁中——等待验证页完成跳转…`, 'auto', {
            refresh: refreshCount, refreshLimit: QR_REFRESH_LIMIT, ...ownerKeep
          }).catch(() => {});
          const minWait = Date.now() + 10_000;
          const dl = Date.now() + 120_000;
          let changedReads = 0;
          while (Date.now() < dl && !pageDone) {
            const st = getAccount(account.id)?.agy?.shell?.state || '';
            if (!inFlight(st)) return 'aborted';
            if (pageClosed()) return lostProgress();
            if (Date.now() >= minWait) {
              const u = curCh.url() || '';
              const navOff = u && navBase && u !== navBase && !u.startsWith('about:');
              const text = (await pageText(curCh).catch(() => '')).trim();
              if (pageClosed()) return lostProgress();
              if (showsReject(text)) return rejectFail();
              if (!text || showsProgress(text)) {
                changedReads = 0;
                if (navOff) navBase = u; // unlocking 中的内部跳页——更新基准继续等
              } else if (navOff || ++changedReads >= 2) {
                pageDone = true;
              }
            }
            if (!pageDone) await sleep(1200);
          }
          if (pageClosed()) return lostProgress();
          if (!pageDone) {
            return unverified('已观察到解锁中，120 秒内未取得最终结果，页面已保留供核对');
          }
        }
        const detail = '页面状态已变化，扫码结果待复核';
        if (!await qrSessionVerifying(account.id, '', { sessionId:pending.id, phase:'review' })) return 'aborted';
        await this.markShellState(account, 'manual_confirmed', detail, 'auto', { qrSessionId: pending.id, ...ownerKeep });
        if (pageClosed()) return lostProgress();
        fs.unlink(qrPath, () => {});
        await closeChallenge();
        try {
          this.submit({ accountId: account.id, action: 'gcpunlock' });
        } catch (e) {
          if (e?.code !== 'DUPLICATE_JOB') throw e;
        }
        return 'pending_review';
      };

      await delivery.guard(chPage.bringToFront().catch(() => {}));
      const firstQr = await receiveImage(chPage);
      /* 首次 Verify 点击同样会产 shell.console 中间页（2026-12-14 用户实证）：
         gatePages=点击前全量快照，除 chPage 外的新生 tab 按 opener 血缘收掉。 */
      for (const p of session.context.pages()) {
        if (p === chPage || p.isClosed() || gatePages.has(p)) continue;
        const op = await p.opener().catch(() => null);
        if ((op === page || op === chPage) && !this.qrChallengeTabs.has(p)) await p.close().catch(() => {});
      }
      logger.warn(`  [${account.email}] QR 已抠取，独立页 /qr/${account.id} 可扫；无自动换新，码失效手动「换一张」（上限 ${QR_REFRESH_LIMIT} 次）${firstQr.qrUrl ? '（payload 已存）' : ''}`);
      /* 未决确认捎带：兜底 gcpunlock 重拉 QR 时，操作员可能已点过「已扫完」
         （state=manual_checking）——别被 setManualQr 冲回 manual_qr 吃掉复核信号。 */
      const pendingCheck = getAccount(account.id)?.agy?.shell?.state === 'manual_checking';
      await setManualQr(`QR 挑战页已出图——打开 /qr/${account.id} 扫码，码失效点「换一张」`, { qrUrl: firstQr.qrUrl, qrMime: firstQr.mime });
      if (pendingCheck) {
        await this.markShellState(account, 'manual_checking', '操作员已提交，扫码结果待复核', 'manual', {
          refresh: refreshCount, refreshLimit: QR_REFRESH_LIMIT, qrUrl: firstQr.qrUrl, qrMime: firstQr.mime
        }).catch(() => {});
      }
      // 自动模式：码一出即提交代发（发送+谷歌确认期间扫码台卡片实时反映进度）
      if (solver) await solver.submit(account, firstQr, refreshCount);
      await addHistory(account.id, { action: 'shellunlock', ok: false, detail: solver ? 'QR 已出图，已提交短信代发 API' : 'QR 已出图，等待人工扫码（手动换新）' });

      while (true) {
        const manualState = await waitForManual();
        if (manualState === 'manual_confirmed') {
          fs.unlink(qrPath, () => {});
          await closeChallenge();
          return { ok: false, state: 'manual_confirmed', detail: '扫码结果待复核', keepOpen: keepAlive, manual: true };
        }
        if (manualState === 'clean') {
          fs.unlink(qrPath, () => {});
          await closeChallenge();
          return { ok: true, state: 'clean', detail: '验证页流程结束，等待复核', keepOpen: keepAlive };
        }
        if (manualState === 'browser_closed') return interrupted();
        /* 确认信号（人工/自动）一律先复核再判——unlocking/跳页/关tab/手动点击同路径 */
        if (['manual_checking', 'scan_nav', 'scan_closed', 'scan_unlocking', 'scan_rejected', 'auto_pass'].includes(manualState)) {
          const verdict = await confirmScanned(manualState);
          if (verdict === 'aborted' || verdict === 'retry') continue;
          if (verdict === 'pending_review') {
            return { ok: false, state: 'manual_confirmed', detail: '扫码结果待复核', keepOpen: keepAlive, manual: true };
          }
          return verdict; // finishFailed 终态结果
        }
        /* 自动代发：auto_dead=API 终局失败直接判负（用户裁决不回落人工）；
           auto_regen=码失效/谷歌未过且次数未尽——全量换码，regenQr 内部已把新码重发给代发。 */
        if (manualState === 'auto_dead') {
          return finishFailed('sms_failed', solver?.dead() || '代发任务终局失败', 'auto');
        }
        if (manualState === 'auto_regen') {
          if (refreshCount >= QR_REFRESH_LIMIT) {
            return finishFailed('sms_failed', `自动代发要求新码但换新已达上限 ${QR_REFRESH_LIMIT} 次`, 'auto');
          }
          fs.rmSync(qrPath, { force: true });
          delivery = beginDelivery();
          try {
            const r = await delivery.guard(regenQr('（自动代发要求新码）'));
            if (!r.ok) {
              if (r.aborted) return { ok: false, state: 'qr_failed', detail: r.error, keepOpen: keepAlive, manual: true };
              if (r.state === 'clean') return finishClean('代发换新重拉：验证门未再出现（已解锁）');
              if (r.state === 'disabled') return finishFailed('disabled', '换新重拉检出 TOS 禁用');
              throw Object.assign(new Error(r.error), { code: 'QR_NO_IMAGE' });
            }
          } catch (e) {
            if (e.code?.startsWith('QR_')) throw e;
            const msg = String(e.message || e);
            const closed = /Target page, context or browser has been closed|has been closed|Target closed/i.test(msg);
            if (!closed) throw e;
            return interrupted();
          }
          continue;
        }
        if (manualState && manualState !== 'refresh_now') {
          await qrSessionResolve(account.id, { result: 'aborted', via: manualState, detail: `人工确认终止：${manualState}` }).catch(() => {});
          fs.unlink(qrPath, () => {});
          await closeChallenge();
          return { ok: false, state: manualState, detail: `人工确认终止：${manualState}`, keepOpen: keepAlive, manual: true };
        }

        /* 手动「换一张」（refresh_now）：全量重拉——regenQr 关旧挑战页 + gate 重导航
           + 重走 Verify 门，clean/disabled 终态它自己检出。先删旧图——/qr 页立刻
           翻成转圈加载，不留旧码让人误扫。 */
        fs.rmSync(qrPath, {force:true});
        if (refreshCount >= QR_REFRESH_LIMIT) {
          return finishFailed('qr_failed', `QR 已换新 ${QR_REFRESH_LIMIT} 次仍未确认扫码，已自动结束`);
        }
        try {
          const requested = getAccount(account.id)?.agy?.shell;
          if (!requested?.refreshRequested || requested.state !== 'manual_qr') continue;
          delivery = beginDelivery(requested.refreshStartedAt);
          delivery.check();
          const r = await regenQr('');
          if (!r.ok) {
            if (r.aborted) return { ok: false, state: 'qr_failed', detail: r.error, keepOpen: keepAlive, manual: true };
            if (r.state === 'clean') return finishClean('换新重拉：验证门未再出现（已解锁）');
            if (r.state === 'disabled') return finishFailed('disabled', '换新重拉检出 TOS 禁用');
            throw Object.assign(new Error(r.error), {code:'QR_NO_IMAGE'});
          }
        } catch (e) {
          if (e.code?.startsWith('QR_')) throw e;
          const msg = String(e.message || e);
          const closed = /Target page, context or browser has been closed|has been closed|Target closed/i.test(msg);
          if (closed) return finishFailed('qr_failed','浏览器或验证页面已关闭，扫码终止','scan_closed');
          throw Object.assign(new Error('换码未完成'), {code:'QR_NO_IMAGE'});
        }
      }

      // 原绑定手机号验证检测：此类账号无法通过接码过 GCP 验证，直接跳过
      const chBound = detectBoundPhoneChallenge(chPage.url(), await pageText(chPage).catch(() => ''));
      if (chBound.matched) {
        const detail = `账号已绑定原手机号（${chBound.reason}），无法通过接码验证，已跳过`;
        logger.warn(`  [${account.email}] ${detail}`);
        await this.markShellState(account, 'bound_phone', detail, 'auto');
        await addHistory(account.id, { action: 'shellunlock', ok: false, detail });
        return { ok: false, state: 'bound_phone', skipped: true, detail, keepOpen: keepAlive };
      }

      // SMS 验证（smsbower UK=16 / go 服务，config.sms 已配）
      const smsr = await runSmsVerification(chPage, account, { country: { dial: '44', iso: 'GB', name: 'United Kingdom' } });
      if (smsr?.state === 'bound_phone') {
        const detail = smsr.detail || '账号已绑定原手机号，无法通过接码验证，已跳过';
        await this.markShellState(account, 'bound_phone', detail, 'auto');
        await addHistory(account.id, { action: 'shellunlock', ok: false, detail });
        return { ok: false, state: 'bound_phone', skipped: true, detail, keepOpen: keepAlive };
      }
      if (!smsr?.ok) {
        return { ok: false, state: 'sms_failed', detail: `SMS 验证失败: ${smsr?.detail || 'unknown'}`, keepOpen: keepAlive };
      }
      logger.ok('  SMS 验证通过');

      // 回壳复核（验证成功后 shell 页应放行）
      await sleep(4000);
      await page.bringToFront().catch(() => {});
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(8000);
      const st2 = classifyCloudShellPage(page.url(), await pageText(page).catch(() => ''));
      await this.markShellState(account, st2, st2 === 'clean' ? 'SMS 验证通过，Cloud Shell 解锁' : `SMS 过但壳仍判 ${st2}`);
      await addHistory(account.id, { action: 'shellunlock', ok: st2 === 'clean', detail: `sms 通过 → 壳态 ${st2}` });
      return { ok: st2 === 'clean', state: st2, detail: st2 === 'clean' ? '解锁成功（SMS 验证通过）' : `SMS 已过但壳态=${st2}`, keepOpen: keepAlive };
    } catch (e) {
      if (['QR_TIMEOUT','QR_NO_IMAGE','QR_CANCELLED'].includes(e.code) || !delivery.finished) {
        const cancelled = e.code === 'QR_CANCELLED';
        const detail = cancelled ? '出码已终止' : e.code === 'QR_TAB_CONFLICT' ? e.message : e.code === 'QR_TIMEOUT' ? '等待二维码超过 120 秒，任务已终止' : '未取得二维码图片，任务已终止';
        const state = cancelled ? 'qr_failed' : 'qr_error';
        const sh = getAccount(account.id)?.agy?.shell;
        if (!['unlocking','manual_checking'].includes(sh?.state)) {
          await qrSessionResolve(account.id,{result:cancelled?'aborted':'system_error',detail});
          await this.markShellState(account,state,detail,'auto');
          await addHistory(account.id,{action:'shellunlock',state,ok:false,detail});
        }
        return {ok:false,state,detail,keepOpen:true};
      }
      return { ok: false, detail: String(e.message || e).slice(0, 140), keepOpen: keepAlive };
    } finally {
      delivery.finish();
      if (this.qrDeliveries.get(account.id) === delivery) this.qrDeliveries.delete(account.id);
      if (session) {
        const { disarmMobileUaRoute } = await import('./google/qr-downgrade.js');
        await disarmMobileUaRoute(session.context).catch(() => {});
        // 仅关闭本任务的独立页，保留共享窗口和人工核对页。
        if (gateTab && !gateTab.isClosed() && !this.qrChallengeTabs.has(gateTab)) await gateTab.close().catch(() => {});
        for (const [p, aid] of [...this.qrChallengeTabs]) {
          if (aid !== account.id) continue;
          await this.closeOwnedChallenge(p, account.id);
        }
        if (target && !target.container) await this.sweepStaleChallengeTabs(session.context, { keep: [session.page] });
      }
      // 保持浏览器与子号容器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  async markShellState(account, state, detail, source, extra = {}) {
    const prev = getAccount(account.id)?.agy || {};
    await patchAccount(account.id, {
      ...(state === 'clean' ? { status: 'logged_in', statusDetail: detail, lastCheckAt: Date.now() } : {}),
      agy: { ...prev, shell: { state, detail, checkedAt: Date.now(), ...(source ? { source } : {}), ...extra } }
    });
  }

  /**
   * 子号容器「创建/启动」（母号专属）：容器 = 母号的预备子号池——
   * 母号的子号一定住容器里，但容器成员≠家庭成员（邀请是独立动作，不联动）。
   * 步骤：ensureChildrenEnv 建环境（幂等）→ 开容器窗（已开则复用置前）
   * → 读容器 jar 列出已登录会话 + 名下绑定子号对照。
   */
  async doChildEnv(account) {
    if (account.parentId) {
      return { ok: false, detail: '容器是母号资产（子号不能建容器）' };
    }
    const env = await ensureChildrenEnv(account);
    if (!env.ok) return { ok: false, detail: `容器环境创建失败: ${env.detail}` };

    const sessionKey = `container:${account.id}`;
    let session = getSession(sessionKey);
    let opened = false;
    if (!session || !isSessionAlive(session)) {
      session = await openProfile(account, { profileOwner: account, profileField: 'childrenProfileId', sessionKey });
      opened = true;
    } else {
      await focusSession(sessionKey).catch(() => {});
    }
    // 容器 jar = 窗内已登录的 Google 会话名单；自动关联本母号下子号（及未分组同邮箱账号）的登录态
    const jar = await readSignedInEmails(session.page).catch(() => []);
    const masterBeforeSync = getAccount(account.id) || account;
    const excludedFromAutoSync = [
      ...(Array.isArray(masterBeforeSync.removedChildren) ? masterBeforeSync.removedChildren : []),
      ...(Array.isArray(masterBeforeSync.familyKicks) ? masterBeforeSync.familyKicks.map((k) => k?.email).filter(Boolean) : [])
    ];
    const isExcludedSync = (em) => excludedFromAutoSync.some((x) => x && sameGoogleAccount(x, em));
    const jarEmails = jar.map((e) => e.email).filter((em) => em && !isExcludedSync(em));
    await patchAccount(account.id, { containerJar: jarEmails });
    if (jar.length) {
      await saveStorageState(account, session.context, { name: `${account.email}.children` }).catch(() => {});
    }

    let linkedCount = 0;
    let adoptedStandalone = 0;
    let createdFromJar = 0;
    const freshMaster = getAccount(account.id) || account;
    const familyRefs = freshMaster.inspect?.family?.memberRefs || [];

    for (const entry of jar) {
      if (!entry?.email || sameGoogleAccount(entry.email, account.email)) continue;
      const existing = listAccounts().find((a) => sameGoogleAccount(a.email, entry.email));
      const famHit = familyRefs.find((r) => r?.email && sameGoogleAccount(r.email, entry.email));

      // 1) 容器窗内已有登录会话，但系统尚未录入：自动建档为本母号的子号并关联家庭状态
      //    （已被踢出家庭或已被手动「移除子号」的邮箱，禁止自动回流进子号列表）
      if (!existing) {
        if (isExcludedSync(entry.email)) continue;
        const cleanEmail = String(entry.email).trim().toLowerCase();
        await importAccounts(cleanEmail, { role: 'child', parentEmail: account.email });
        const createdId = idForEmail(cleanEmail);
        if (getAccount(createdId)) {
          await patchAccount(createdId, {
            status: 'logged_in',
            statusDetail: `已从 Roxy 容器自动导入并关联登录态 (authuser=${entry.authuser})`,
            lastLoginAt: Date.now(),
            lastCheckAt: Date.now(),
            ...(famHit ? { inviteState: 'joined' } : {}),
            ...(famHit?.name && famHit.name !== 'Member' ? { label: famHit.name } : {}),
            screen: {
              state: 'ok',
              reason: 'container_linked',
              detail: `Roxy 容器窗内已有登录会话 (authuser=${entry.authuser})`,
              checkedAt: Date.now()
            }
          });
          createdFromJar++;
          linkedCount++;
        }
        continue;
      }

      // 2) 系统内存在未分组（standalone）账号恰好已登录在该容器窗内：自动挂载到本母号下（绝不抢别的母号或降级母号）
      if (existing.role === 'standalone' && !existing.parentId && !isExcludedSync(entry.email)) {
        await patchAccount(existing.id, {
          role: 'child',
          parentId: account.id,
          parentEmail: account.email,
          status: 'logged_in',
          statusDetail: `已从 Roxy 容器自动关联并挂载 (authuser=${entry.authuser})`,
          lastLoginAt: existing.lastLoginAt || Date.now(),
          lastCheckAt: Date.now(),
          ...(famHit ? { inviteState: 'joined' } : {}),
          screen: {
            ...(existing.screen || {}),
            state: 'ok',
            reason: 'container_linked',
            detail: `Roxy 容器窗内已有登录会话 (authuser=${entry.authuser})`,
            checkedAt: Date.now()
          }
        });
        adoptedStandalone++;
        linkedCount++;
      }
    }

    const children = [];
    for (const a of listAccounts().filter((x) => x.parentId === account.id)) {
      const mine = jar.find((e) => sameGoogleAccount(e.email, a.email));
      const famHit = familyRefs.find((r) => r?.email && sameGoogleAccount(r.email, a.email));
      if (mine) {
        await patchAccount(a.id, {
          status: 'logged_in',
          statusDetail: `已关联容器登录态 (authuser=${mine.authuser})`,
          lastLoginAt: a.lastLoginAt || Date.now(),
          lastCheckAt: Date.now(),
          ...(famHit && a.inviteState !== 'joined' ? { inviteState: 'joined' } : {}),
          ...(a.screen?.state !== 'ok'
            ? {
                screen: {
                  ...(a.screen || {}),
                  state: 'ok',
                  reason: 'container_linked',
                  detail: `Roxy 容器窗内已有登录会话 (authuser=${mine.authuser})`,
                  checkedAt: Date.now()
                }
              }
            : {})
        });
        linkedCount++;
      }
      const updated = getAccount(a.id) || a;
      children.push({
        email: updated.email,
        inviteState: updated.inviteState || 'none',
        screen: mine ? 'ok' : updated.screen?.state || 'unknown',
        inContainer: Boolean(mine),
        authuser: mine?.authuser ?? null
      });
    }
    const inJar = children.filter((c) => c.inContainer).length;
    const winLabel = freshMaster.childrenProfileName ? `「${freshMaster.childrenProfileName}」` : env.profileId || '';
    const extraNotes = [
      createdFromJar ? `自动入库 ${createdFromJar} 个` : '',
      adoptedStandalone ? `纳管未分组 ${adoptedStandalone} 个` : ''
    ].filter(Boolean);
    const adoptNote = extraNotes.length ? `（${extraNotes.join('，')}）` : '';
    const detail = `容器${env.created ? '新建' : '已就绪'} ${winLabel}${opened ? '，窗口已启动' : '，窗口复用'}：检测到 ${jar.length} 个登录会话，已关联子号 ${inJar}/${children.length}${adoptNote}`;
    await addHistory(account.id, { action: 'childenv', ok: true, detail });
    this.emit('accounts', listAccounts());
    logger.ok(`[${account.email}] ${detail}`);
    return { ok: true, detail, env, jar: jarEmails, linkedCount, createdFromJar, adoptedStandalone, children, keepOpen: true };
  }

  /**
   * 主动扫描容器当前处于登录状态的账号（母号专属，只读对账不自动建档）：
   * 复用或拉起母号子号容器 → 强制拉取最新 ListAccounts 协议列表（新开窗预热+3 拍重试，无 DOM 假阳性兜底）
   * → 走 reconcileContainerSessions 刷新各子号 logged_in / logged_out 状态与 master.containerJar。
   */
  async doContainerScan(account) {
    /* 池化重写（2026-12-07 母号容器废除）：扫描对象是账号所属池容器的会话列表，
       对账对象是池成员（poolContainerId 匹配），与母号不再有任何关系。
       母号跑这个动作没有意义——母号一窗一号，没有"容器登录态"可扫。 */
    if (account.role === 'master') {
      return { ok: false, detail: '母号一窗一号无容器可扫——请到子号页对池子号执行扫描（扫的是所属池容器全部会话）' };
    }
    if (!account.poolContainerId) {
      return { ok: false, detail: '该账号不在池容器中（先入池）' };
    }
    const poolId = account.poolContainerId;
    const storeMod = await import('./store.js');
    const poolMod = await import('./pool.js');
    const pool = storeMod.getPoolContainer(poolId);
    if (!pool) return { ok: false, detail: `池容器记录缺失 (${poolId})` };
    const pseudo = poolMod.poolPseudoAccount(pool);
    const sessionKey = `pool:${poolId}`;
    let session = getSession(sessionKey);
    let opened = false;
    if (!session || !isSessionAlive(session)) {
      session = await openProfile(account, {
        profileOwner: pseudo, profileField: 'adsProfileId', sessionKey
      });
      opened = true;
    }

    /* 新开窗预热+重试（2026-12-05 ox52g0y 案）：Roxy 浏览器 CDP 通了 ≠ 网络就绪——
       代理隧道/首tab初始化要几秒，此时 ListAccounts 全路径失败，扫描报"未能读取"。
       预热 4s + 最多 3 拍读取（拍间 4s）， transient 抖动自愈。
       废弃 DOM 合成兜底：readSignedInEmails 把过期会话也合成 valid:true，
       会批量误判已登——宁可如实失败重试，不可假阳性。 */
    let proto = null;
    let source = 'protocol';
    if (opened) await sleep(4000);
    for (let attempt = 0; attempt < 3 && !proto?.ok; attempt++) {
      if (attempt) await sleep(4000);
      proto = await listBrowserAccountsProto(session.context, { allowNewTab: true }).catch(() => null);
    }
    if (proto?.ok) {
      session._lastListAccounts = { at: Date.now(), proto };
    }

    if (!proto?.ok) {
      const detail = '扫描容器登录态失败（未能读取 Google 会话列表）';
      await addHistory(account.id, { action: 'containerscan', ok: false, detail });
      return { ok: false, detail, keepOpen: true };
    }

    /* 池成员对账（2026-12-07）：成员 = poolContainerId 匹配的全部账号。
       valid 命中 → logged_in 修正（尊重人工标死）；无命中/失效 → logged_out。
       规则与 reconcileContainerSessions 同构，但没有任何母号维度数据要写。 */
    const members = listAccounts().filter((a) => a.poolContainerId === poolId);
    const now = Date.now();
    let validCount = 0, expiredCount = 0, rescuedCount = 0;
    for (const member of members) {
      const hit = proto.accounts.find((a) => sameGoogleAccount(a.email, member.email));
      const isManualDead = member.screen?.state === 'dead' && member.screen?.reason === 'manual';
      if (hit && hit.valid) {
        validCount++;
        if (isManualDead) continue;
        if (member.status !== 'logged_in' || member.screen?.state === 'dead') {
          rescuedCount++;
          await patchAccount(member.id, {
            status: 'logged_in',
            screen: { state: 'none', reason: '', at: now },
            lastLoginAt: member.lastLoginAt || now
          }).catch(() => {});
        }
      } else {
        expiredCount++;
        if (member.status === 'logged_in' && !isManualDead) {
          await patchAccount(member.id, { status: 'logged_out' }).catch(() => {});
        }
      }
    }
    const rec = { ok: true, validCount, expiredCount, rescuedCount };

    const children = members;
    const onlineAll = proto.accounts.filter((a) => a.valid).map((a) => a.email);
    const expiredAll = proto.accounts.filter((a) => !a.valid).map((a) => a.email);
    const unmanagedOnline = onlineAll.filter(
      (em) => !members.some((c) => sameGoogleAccount(c.email, em))
    );
    const parts = [
      `池成员在线 ${rec.validCount}/${members.length}`,
      rec.expiredCount ? `掉登/失效 ${rec.expiredCount}` : '',
      rec.rescuedCount ? `修正已登 ${rec.rescuedCount}` : '',
      unmanagedOnline.length ? `未入库在线 ${unmanagedOnline.length}` : ''
    ].filter(Boolean);
    const detail = `扫描完成：窗内在线 ${onlineAll.length} 个（${parts.join(' · ')}）`;
    await addHistory(account.id, { action: 'containerscan', ok: true, detail });
    logger.ok(`[${account.email}] ${detail}${source === 'dom_fallback' ? ' [DOM 兜底]' : ''}`);
    return {
      ok: true,
      detail,
      opened,
      source,
      validCount: rec.validCount,
      expiredCount: rec.expiredCount,
      rescuedCount: rec.rescuedCount,
      onlineEmails: onlineAll,
      expiredEmails: expiredAll,
      unmanagedEmails: unmanagedOnline,
      accounts: proto.accounts,
      keepOpen: true
    };
  }

  /**
   * 人机检测（仅子号，手动复核/翻案工具）：容器窗跑一遍 AddSession 登录流，
   * challengeWaitMs=0 撞人机秒收口 → screen.dead；跑通 → screen.ok（死号翻案
   * 解锁门禁 + 顺手落成 logged_in）；证据不足 → unknown。
   * 模型说明：导入不筛（用户自证号活），运行中撞人机自动判死；
   * precheck 是给死号一个权威复检机会，不在 DEAD_GATE 内故可对死号执行。
   * 母号不跑——母号保留人工接管路径，不做死号判定。
   */
  async doPrecheck(account, job) {
    if (!account.parentId) {
      return { ok: false, detail: 'precheck 只对子号有效（母号走登录+人工接管路径）' };
    }
    const target = this.resolveSessionTarget(account);
    if (!target.container) {
      return { ok: false, detail: `母号 ${account.parentId} 不存在，无法开容器窗` };
    }
    const { session, opened } = await this.ensureSession(account, 'login');
    let keepAlive = false;
    try {
      const r = await loginGoogle(account, await this.workPage(session, !opened), session.context, {
        addSession: true,
        containerName: `${target.owner.email}.children`,
        challengeWaitMs: 0 // 检测即判定：撞人机秒收口，不等人工过码
      });
      const scr = await markScreenFromLogin(account, r);
      await addHistory(account.id, {
        action: 'precheck',
        ok: scr === 'ok',
        detail: `${scr}: ${r.state || ''} ${r.detail || ''}`.slice(0, 300)
      });
      if (scr === 'ok') {
        // 深度检测通过 = 已在容器里登录成功——状态直接落成 logged_in
        await patchAccount(account.id, {
          status: 'logged_in',
          statusDetail: `人机检测通过（authuser=${r.authuser ?? '?'}）`,
          lastLoginAt: Date.now(),
          lastCheckAt: Date.now()
        });
        await bumpStat(account.id, 'loginOk');
        keepAlive = true; // 容器窗留着干活
      } else {
        // 死号是终局无需人工；unknown 才值得留窗看一眼
        keepAlive = scr === 'unknown' && this.keepOnError();
      }
      return {
        ok: scr === 'ok',
        state: scr,
        detail: scr === 'dead' ? `死号：${r.state} ${r.detail || ''}` : scr === 'ok' ? '人机检测通过' : `检测无结论: ${r.state || ''} ${r.detail || ''}`,
        keepOpen: keepAlive
      };
    } finally {
      // 保持浏览器与子号容器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  async doPayments(account, job) {
    const { session } = await this.ensureSession(account, 'payments');
    let keepAlive = false;
    try {
      const auth = await this.ensureLoggedIn(account, session);
      if (!auth.ok) {
        keepAlive = this.keepOnError();
        return { ok: false, detail: `登录失败，未执行关闭支付资料: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
      }
      // 容器子号：按 authuser 寻址设置页——不带参数会关错号（authuser=0 的支付资料）
      const target = this.resolveSessionTarget(account);
      let payOpts = {};
      if (target.container) {
        let au = Number.isSafeInteger(auth.authuser) ? auth.authuser : null;
        if (au == null) {
          const { verifyContainerAccount } = await import('./google/container-identity.js');
          const proof = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
          au = proof?.ok && Number.isSafeInteger(proof.authuser) ? proof.authuser : null;
        }
        if (au == null) {
          keepAlive = this.keepOnError();
          return { ok: false, detail: '容器名单里找不到本号 authuser，拒绝执行关支付（防误关 authuser=0）', keepOpen: keepAlive };
        }
        const base = config.payments?.settingsUrl || '';
        payOpts = { url: `${base}${base.includes('?') ? '&' : '?'}authuser=${au}` };
      }
      const r = await closePaymentsProfile(account, session.page, {
        ...payOpts,
        onReview: message => {
          if (!job) return;
          job.manual = {kind:'payments', message:`${message}。系统将在 90 秒内观察结果`};
          this.emit('job', job);
        }
      });
      // 只有真的走完关闭动作（state==='closed'）才计数；
      // already_closed / no_profile 是「本来就不需要关」，只写 history，避免 stats 虚高
      const decision = paymentsStatDecision(r);
      if (decision.countClosed) await bumpStat(account.id, 'paymentsClosed');
      if (decision.statusOk) {
        const checkedAt = Date.now();
        const inspect = getAccount(account.id)?.inspect || {};
        await patchAccount(account.id, {
          status: 'logged_in',
          statusDetail: `支付资料: ${r.detail}`,
          lastCheckAt: checkedAt,
          inspect: { ...inspect, payments: {state:'closed_or_none', detail:r.detail, checkedAt} }
        });
      }
      await addHistory(account.id, { action: 'payments', ok: r.ok, detail: `${r.state}: ${r.detail}` });
      keepAlive = !r.ok && this.keepOnError();
      return { ...r, ok: r.ok, state: r.state, counted: decision.countClosed, keepOpen: keepAlive };
    } finally {
      if (job?.manual?.kind === 'payments') {
        delete job.manual;
        this.emit('job', job);
      }
      // 容器窗（session.profileOwner）永不自动关——共享工作台，只认显式 close
      // 母号窗永不自动关：用户要实时盯操作纠错，只认显式 close
    }
  }

  async doProbe(account) {
    const { session, opened } = await this.ensureSession(account, 'probe');
    try {
      const target = this.resolveSessionTarget(account);
      if (target.container) {
        // 容器子号：probeLogin 读的是 authuser=0——子号判据只能是名单成员；
        // 家庭/付款侦察是母号侧职责，子号页按 authuser=0 导航会看错号，跳过。
        // scanless 成员判定（废扫描，同 ensureLoggedIn）
        const { verifyContainerAccount } = await import('./google/container-identity.js');
        const proof = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
        const au = proof?.ok && Number.isSafeInteger(proof.authuser) ? proof.authuser : null;
        await patchAccount(account.id, {
          lastCheckAt: Date.now(),
          status: proof?.ok ? 'logged_in' : 'logged_out',
          statusDetail: proof?.ok ? `容器会话有效 (authuser=${au})` : '不在容器会话（scanless 单导航复核）'
        });
        return { ok: true, detail: '容器探测完成', authuser: au };
      }
      const auth = await probeLogin(session.page, session.context, { navigate: true });
      const fam = auth.loggedIn ? await readFamilyOverview(account, session.page) : null;
      const pay = auth.loggedIn ? await probePaymentsProfile(account, session.page) : null;
      await patchAccount(account.id, {
        lastCheckAt: Date.now(),
        status: auth.loggedIn ? 'logged_in' : 'logged_out',
        statusDetail: auth.loggedIn ? `会话有效 ${auth.email || ''}`.trim() : '未登录'
      });
      return { ok: true, detail: '探测完成', auth, family: fam, payments: pay };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  async doWarmup(account) {
    const visits = config.warmup?.visits || ['https://www.google.com/'];
    const { session, opened } = await this.ensureSession(account, 'warmup');
    try {
      for (const url of visits) {
        try {
          await goto(session.page, url, { timeout: 30000, tries: 1 });
          const t = await pageText(session.page, 200);
          logger.dim(`  预热访问 ${url} (${t.length} 字)`);
          await sleep(1500 + Math.floor(Math.random() * 2500));
        } catch (e) {
          logger.warn(`  预热访问失败 ${url}: ${e.message}`);
        }
      }
      await addHistory(account.id, { action: 'warmup', ok: true, detail: visits.join(',') });
      return { ok: true, detail: `已预热 ${visits.length} 个站点` };
    } finally {
      // 保持浏览器常开供连续操作，仅响应显式关闭 / 全部停止
    }
  }

  /**
   * 子号侧：接受家庭邀请（幂等，已经在家庭里就是 joined）。
   * 先探登录，未登录 / 登错号才走 doLogin。
   */
  /** 用户规则（2026-12-03）：接受邀请流程里登录卡人机/死号 = 账号已死 =
   * 自动排队母号侧 familycancel 取消其家庭邀请，免得死邀请挂着占风控样本。 */
  async autoCancelDeadChildInvite(account, why) {
    const master = account?.parentId ? getAccount(account.parentId) : null;
    if (!master) return;
    try {
      const job = this.submit({ accountId: master.id, action: 'familycancel', params: { emails: [account.email] } });
      logger.info(`[${account.email}] ${why}——已自动排队取消其家庭邀请（job ${job?.id || '?'}）`);
    } catch (e) {
      logger.warn(`[${account.email}] 自动取消邀请入队失败: ${e.message}`);
    }
  }

  /** joined 归属复核（2026-12-14）：在子号 details 渲染态找「Family manager/管理员」行
   *  → 打开其成员页抓管理员邮箱 → 与本母号邮箱比对。
   *  返回 {foreign, managerEmail}；拿不到证据返回 null（不判，避免误杀）。 */
  async checkForeignFamily(wp, account, masterId, authuser) {
    const master = masterId ? getAccount(masterId) : null;
    if (!master) return null;
    await wp.goto(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await wp.waitForSelector('a[href*="family/member/"]', { timeout: 8000 }).catch(() => {});
    await sleep(1500);
    const mgrId = await wp.evaluate(() => {
      for (const a of document.querySelectorAll('a[href*="family/member/"]')) {
        const text = (a.innerText || a.textContent || '');
        if (!/manager|管理员/i.test(text)) continue;
        const m = (a.getAttribute('href') || '').match(/family\/member\/g\/(-?\d+)/);
        if (m) return m[1];
      }
      return '';
    }).catch(() => '');
    if (!mgrId) return null;
    const { probeMemberEmailsRpc } = await import('./google/family-proto.js');
    const info = await probeMemberEmailsRpc(wp, [mgrId], { authuser }).catch(() => ({}));
    const managerEmail = (info?.[mgrId]?.emails || []).find((e) => !sameGoogleAccount(e, account.email));
    if (!managerEmail) return null;
    return { foreign: !sameGoogleAccount(managerEmail, master.email), managerEmail };
  }

  async doFamilyAccept(account, job) {
    const masterId = String(job?.params?.masterId || account.parentId || '');
    if (job?.params?.masterId && account.parentId !== masterId) {
      return { ok: false, detail: '子号归属已变化，请从当前归属母号处理邀请' };
    }
    const { session, opened } = await this.ensureSession(account, 'familyaccept');
    let keepAlive = false;
    let tempTab = null;
    let joinedOk = false;
    try {
      const target = this.resolveSessionTarget(account);
      let authuser = null;
      if (target.container) {
        /* scanless 槽位取证（2026-12-03 废扫描）：逐槽 /u/N 扫描 = 全部会话串门，
           N 个子号扫 N 遍，死号连坐风险——登录路径已废，这里同款替换。
           authuser=email 单导航：活会话准确路由直达本槽，无会话回落默认槽由 marker 复核识别。 */
        const { verifyContainerAccount } = await import('./google/container-identity.js');
        const proof = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
        authuser = proof?.ok && Number.isSafeInteger(proof.authuser) ? proof.authuser : null;
        if (authuser == null) {
          const auth = await this.ensureLoggedIn(account, session, { fresh: !opened });
          if (!auth.ok) {
            keepAlive = this.keepOnError();
            if (SCREEN_DEAD_STATES.has(auth.login?.state)) await this.autoCancelDeadChildInvite(account, `登录撞人机/死号(${auth.login?.state})`);
          return { ok: false, detail: `登录失败，未执行接受邀请: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
          }
          const proof2 = await verifyContainerAccount(session.context, account.email.trim().toLowerCase()).catch(() => null);
          authuser = proof2?.ok && Number.isSafeInteger(proof2.authuser) ? proof2.authuser : null;
          if (authuser == null) {
            keepAlive = this.keepOnError();
            return { ok: false, detail: '补登后仍不在容器名单，放弃接受邀请', keepOpen: keepAlive };
          }
        }
      } else {
        const probe = await probeLogin(session.page, session.context, { navigate: true });
        const sameUser = !probe.email || sameGoogleAccount(probe.email, account.email);
        if (!probe.loggedIn || !sameUser) {
          logger.warn(`[${account.email}] 会话无效（${probe.email || '未登录'}），先执行登录`);
          const auth = await this.ensureLoggedIn(account, session);
          if (!auth.ok) {
            keepAlive = this.keepOnError();
            await addHistory(account.id, {
              action: 'familyaccept',
              ok: false,
              detail: `登录失败，未接受邀请: ${auth.login?.detail || ''}`.slice(0, 300)
            });
            if (SCREEN_DEAD_STATES.has(auth.login?.state)) await this.autoCancelDeadChildInvite(account, `登录撞人机/死号(${auth.login?.state})`);
          return { ok: false, detail: `登录失败，未执行接受邀请: ${auth.login?.detail || ''}`, keepOpen: keepAlive };
          }
        }
      }

      // 协议注入优先（2026-12-03 抓包逆向 SZ903d，gabouerfritz 实证进组）；失败回落 UI 驱动。
      // 池容器并行：容器目标一律开独立 tab——workPage 窗口已开时回落共享 session.page，多号同导航互踩
      const wp = target.container
        ? await session.context.newPage().catch(() => session.page)
        : await this.workPage(session, !opened);
      if (wp && wp !== session.page) tempTab = wp;
      const au = authuser ?? 0;
      await wp.goto(`https://myaccount.google.com/u/${au}/family/pendinginvitations?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(1500);
      const { acceptInvitationRpc } = await import('./google/family-proto.js');
      let r = await acceptInvitationRpc(wp, { authuser: au });
      logger.info(`[${account.email}] 协议接受邀请: ${r.state || (r.ok ? 'ok' : 'fail')} ${r.detail || r.error || ''}`);
      if (!r.ok && r.state !== 'no_invite' && r.state !== 'joined') {
        logger.warn(`[${account.email}] 协议接受未果，回落 UI 驱动`);
        r = await acceptFamilyInvite(account, wp, { authuser });
      }

      let inviteState = null;
      if (r.state === 'joined') {
        /* 归属复核（2026-12-14）：joined 只证明「在组」，不证明是「本母号的组」——
           进组前已在别家（before.joined 短路）或 pending 页多邀请并存兑到别家 token，
           都会误标 joined。渲染态找管理员行 → 成员页抓管理员邮箱 → 与本母号比对。 */
        const foreign = await this.checkForeignFamily(wp, account, masterId, au).catch(() => null);
        if (foreign?.foreign) {
          inviteState = 'conflict';
          const detail = `已在其他家庭（管理员 ${foreign.managerEmail}），非本母号家庭`;
          await patchAccount(account.id, { inviteState, lastCheckAt: Date.now() });
          await setStatus(account.id, 'logged_in', `家庭邀请: ${detail}`);
          await addHistory(account.id, { action: 'familyaccept', ok: false, detail });
          logger.warn(`[${account.email}] ${detail}`);
          return { ok: false, state: 'conflict', detail, keepOpen: keepAlive, manual: false };
        }
        inviteState = 'joined';
        await patchAccount(account.id, { inviteState, lastCheckAt: Date.now() });
        await setStatus(account.id, 'logged_in', `家庭邀请: ${r.detail}`);
        /* 拉入即同步（2026-12-14 用户裁决）：子号进组后自动给母号跑 familysync+订阅复核，
           成员名单/共享态/订阅立即新鲜——子号「共享·X」徽章不等下次母号登录侦察。
           队列已有本母号 familysync 就跳过（批量接受会连发）。 */
        if (masterId && !this.queue.some((j) => j.accountId === masterId && j.action === 'familysync')) {
          this.submit({ accountId: masterId, action: 'familysync', params: { withSubscription: true } });
        }
      } else if (r.state === 'rejected') {
        inviteState = 'rejected';
        await patchAccount(account.id, { inviteState, lastCheckAt: Date.now() });
        await setStatus(account.id, 'needs_verification', `家庭邀请: ${r.detail}`);
      } else if (r.state === 'no_invite') {
        // 没有待处理邀请：账号本身是好的，别降级 inviteState
        await setStatus(account.id, 'logged_in', `家庭邀请: ${r.detail}`);
      } else if (r.state === 'captcha') {
        await setStatus(account.id, 'captcha', r.detail);
        await this.autoCancelDeadChildInvite(account, '接受邀请撞人机'); // 用户规则：死号自动踢出邀请列表
      }
      // unknown：保留现场，状态不动，交给人工

      await addHistory(account.id, {
        action: 'familyaccept',
        ok: Boolean(r.ok),
        detail: `${r.state}: ${r.detail}`.slice(0, 300),
        masterId
      });
      joinedOk = Boolean(r.ok);
      keepAlive = !r.ok && this.keepOnError();
      return {
        ok: Boolean(r.ok),
        state: r.state,
        detail: r.detail,
        inviteState,
        masterId,
        keepOpen: keepAlive
      };
    } finally {
      // 容器窗常开；成功加入后收掉临时工作 tab（保留至少 1 个存活 tab），避免连续操作堆积标签页
      if (joinedOk && tempTab && typeof tempTab.isClosed === 'function' && !tempTab.isClosed()) {
        const liveTabs =
          typeof session?.context?.pages === 'function'
            ? session.context.pages().filter((p) => (typeof p?.isClosed === 'function' ? !p.isClosed() : true))
            : null;
        if (!liveTabs || liveTabs.length > 1) await tempTab.close().catch(() => {});
      }
    }
  }

  /**
   * 一键链路。按 planChain 的计划分流：
   * - master：登录母号 → 邀请自己的子号 → 逐个子号标 sent → 关支付资料 →
   *   把子号的 familyaccept 任务入队（**不给子号在本 job 开浏览器**，交给队列限流）
   * - child：登录 → 接受家庭邀请 → 关支付资料
   * - solo：与改造前完全一致（登录 → 邀请手写邮箱列表 → 支付资料）
   */
  async doChain(account, job) {
    const steps = [];
    // 链路本身**不开浏览器**：实例由下面的 doLogin / doFamily / doPayments / doFamilyAccept 打开，
    // 它们的 action（'login'/'family'/'payments'/'familyaccept'）都在必检清单里，与 'chain' 等价。
    // 这里只把 'chain' 的判定留痕，事后能从日志看出这次链路是按哪套代理策略跑的。
    logger.dim(`[${account.email}] ${describePolicy('chain', config)}`);
    const children = listAccounts({ parentId: account.id });
    const plan = planChain(account, children, { capacity: account.capacity });
    steps.push({
      step: 'plan',
      ok: true,
      mode: plan.mode,
      invitees: plan.invitees,
      enqueue: plan.enqueue.length,
      truncated: plan.truncated
    });

    if (plan.truncated > 0) {
      logger.warn(
        `[${account.email}] 容量 ${plan.invitees.length} 已满，${plan.truncated} 个子号本次不邀请: ${plan.overflowChildren.join(', ')}`
      );
    }

    const loginRes = await this.doLogin(account);
    steps.push({ step: 'login', ...loginRes });
    if (!loginRes.ok) {
      return { ok: false, mode: plan.mode, detail: `链路在第 1 步中断: ${loginRes.detail}`, steps };
    }

    if (plan.mode === 'master') return this.doChainMaster(account, job, plan, children, steps);
    if (plan.mode === 'child') return this.doChainChild(account, job, steps);

    // solo：保持改造前的行为，回归口径不变
    const famRes = await this.doFamily(account, job);
    steps.push({ step: 'family', ...famRes });

    const payRes = await this.doPayments(account, job);
    steps.push({ step: 'payments', ...payRes });

    const ok = Boolean(famRes.ok || payRes.ok);
    return { ok, keepOpen: true, detail: `登录 ok / 邀请 ${famRes.ok ? 'ok' : 'fail'} / 支付 ${payRes.ok ? 'ok' : 'fail'}`, steps };
  }

  /** 母号链路：邀请自己的子号，然后把子号的接受任务排进队列 */
  async doChainMaster(account, job, plan, children, steps) {
    const autoInvite = config.family?.autoInviteChildren !== false;
    const manual = (job?.params?.invitees?.length ? job.params.invitees : config.family?.invitees || [])
      .map((s) => String(s).trim())
      .filter(Boolean);
    // 有子号就按计划邀请；没有子号 / 关掉自动邀请 → 回落到手写列表（老行为）
    const invitees = autoInvite && plan.invitees.length ? plan.invitees : manual;

    // countStat:false —— familySent 在这里按「每个成功的子号 +1」计，doFamily 内部不再重复加
    // autoAccept:false —— 链路在关支付后再统一入队 familyaccept
    const famRes = await this.doFamily(account, { params: { invitees, countStat: false, autoAccept: false } });
    steps.push({ step: 'family', ...famRes });

    const sentEmails = new Set(
      (famRes.results || []).filter((r) => r.ok).map((r) => String(r.invitee || '').trim().toLowerCase())
    );
    const sentChildren = children.filter((c) => {
      const email = String(c.email || '').trim().toLowerCase();
      return Boolean(email) && sentEmails.has(email) && plan.invitees.includes(email);
    });

    for (const child of sentChildren) {
      await patchAccount(child.id, { inviteState: 'sent', lastCheckAt: Date.now() });
      await bumpStat(account.id, 'familySent');
    }
    steps.push({
      step: 'family-mark-children',
      ok: sentChildren.length > 0,
      detail: sentChildren.length ? `已标记 ${sentChildren.length} 个子号为 sent` : '没有子号被成功邀请',
      children: sentChildren.map((c) => c.email)
    });
    if (sentChildren.length < plan.invitees.length) {
      logger.warn(
        `[${account.email}] 计划邀请 ${plan.invitees.length} 个子号，实际只发出 ${sentChildren.length} 个邀请`
      );
    }

    const payRes = await this.doPayments(account, job);
    steps.push({ step: 'payments', ...payRes });

    // 只给「邀请确实发出去了」的子号排队接受，避免白开浏览器
    const sentIds = new Set(sentChildren.map((c) => String(c.id)));
    const queuePlan = { ...plan, enqueue: plan.enqueue.filter((i) => sentIds.has(String(i.accountId))) };

    let queued = [];
    if (config.family?.autoAcceptOnChildChain !== false) {
      try {
        queued = applyPlanQueue(queuePlan, account.id, (payload) => this.submit(payload));
      } catch (e) {
        logger.warn(`[${account.email}] 子号接受任务入队失败: ${e.message}`);
      }
    }
    steps.push({
      step: 'enqueue-children',
      ok: queued.length > 0,
      detail: queued.length ? `已入队 ${queued.length} 个子号的接受邀请任务` : '没有子号需要接受邀请',
      accounts: queuePlan.enqueue.map((i) => i.accountId),
      jobs: queued.map((j) => j.id)
    });
    if (plan.truncated > 0) {
      steps.push({
        step: 'family-overflow',
        ok: false,
        detail: `${plan.truncated} 个子号超出容量 ${plan.invitees.length}，本次未邀请`,
        overflowChildren: plan.overflowChildren
      });
    }

    const ok = Boolean(famRes.ok || payRes.ok);
    return {
      ok,
      keepOpen: true,
      mode: 'master',
      detail:
        `登录 ok / 邀请 ${sentChildren.length}/${plan.invitees.length} / 支付 ${payRes.ok ? 'ok' : 'fail'}` +
        `${plan.truncated ? ` / 超容量 ${plan.truncated} 个未邀请` : ''} / 入队 ${queued.length}`,
      plan,
      warnings: plan.warnings,
      truncated: plan.truncated,
      overflowChildren: plan.overflowChildren,
      queued: queued.map((j) => j.id),
      steps
    };
  }

  /** 子号链路：登录后接受母号邀请，再关支付资料 */
  async doChainChild(account, job, steps) {
    let acceptRes;
    if (config.family?.autoAcceptOnChildChain === false) {
      acceptRes = { ok: false, skipped: true, detail: 'autoAcceptOnChildChain=false，跳过接受邀请' };
    } else {
      acceptRes = await this.doFamilyAccept(account, job);
    }
    steps.push({ step: 'familyaccept', ...acceptRes });

    const payRes = await this.doPayments(account, job);
    steps.push({ step: 'payments', ...payRes });

    const ok = Boolean(acceptRes.ok || payRes.ok);
    return {
      ok,
      keepOpen: true,
      mode: 'child',
      detail: `登录 ok / 接受邀请 ${acceptRes.ok ? 'ok' : 'fail'} / 支付 ${payRes.ok ? 'ok' : 'fail'}`,
      steps
    };
  }

  async stopAll() {
    // A manually stopped container must not immediately reopen for the next scoped item.
    const pending = this.queue.filter(j => j.params?.containerParent);
    this.queue = this.queue.filter(j => !j.params?.containerParent);
    for (const j of pending) {
      j.state = 'cancelled'; j.endedAt = Date.now(); j.error = '用户停止了容器队列';
      this.emit('job', j);
    }
    for (const j of this.jobs.values()) if (j.params?.containerParent && j.state === 'running') j.cancelRequested = true;
    for (const step of this.manualSteps.values()) step.finish('stopped');
    if (pending.length) this.emit('jobs', this.jobList());
    const n = await closeAllSessions();
    for (const acc of listAccounts()) {
      if (['running', 'launching'].includes(acc.status)) await setStatus(acc.id, 'pending', '实例已关闭');
    }
    logger.info(`已关闭 ${n} 个实例`);
    return n;
  }
}

export const runner = new Runner();
