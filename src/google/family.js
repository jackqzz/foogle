import { config } from '../config.js';
import { sleep } from '../util/fsx.js';
import { logger } from '../util/log.js';
import { clickFirst, fillFirst, firstVisible, goto, hasText, pageText, shot, dumpDom, waitAny, dismissPrompts } from './common.js';
import { sameGoogleAccount } from '../util/gmail.js';

const INVITE_TRIGGER = [
  'button:has-text("邀请家庭成员")',
  'a:has-text("邀请家庭成员")',
  'button:has-text("邀请成员")',
  'button:has-text("添加家庭成员")',
  'button:has-text("添加成员")',
  'div[role="button"]:has-text("邀请家庭成员")',
  'button:has-text("Invite family member")',
  'button:has-text("Invite member")',
  'a:has-text("Invite family member")',
  'button:has-text("Add family member")'
];

const EMAIL_FIELD = [
  'div[role="dialog"] input[type="email"]',
  'input[type="email"]',
  'div[role="dialog"] input[type="text"]',
  'input[aria-label*="电子邮件"]',
  'input[aria-label*="邮箱"]',
  'input[aria-label*="Email" i]',
  'input[name="email"]',
  'input[type="text"]'
];

const SEND_BUTTON = [
  'div[role="dialog"] button:has-text("发送")',
  'div[role="dialog"] button:has-text("发送邀请")',
  'button:has-text("发送邀请")',
  'button:has-text("发送")',
  'button:has-text("邀请")',
  'div[role="dialog"] button:has-text("Send")',
  'button:has-text("Send")',
  'button:has-text("Invite")'
];

const SUCCESS = ['邀请已发送', '已发送邀请', '邀请已发出', '邀请发送成功', '已向', 'Invitation sent', 'Invite sent', '已邀请'];
const LIMIT = ['已达到上限', '家庭成员上限', '最多只能', '无法再添加', 'family is full', 'reached the limit'];
const CONFLICT = ['已属于其他家庭', '已经属于某个家庭', '其他家庭群组', 'already in a family', 'another family'];
const FAIL = ['无法邀请', '无法发送邀请', '邀请失败', 'can\'t invite', 'couldn\'t invite', 'unable to invite'];

/* ------------------------------------------------------------------ *
 * 接受家庭邀请（子号侧）
 * 选择器全部集中在文件顶部：Google 的家庭页 id 会变，靠一串候选兜底。
 * ------------------------------------------------------------------ */

/** 「接受邀请 / 加入家庭」入口：详情页按钮、邀请卡片、弹窗里的按钮都算 */
const JOIN_TRIGGER = [
  'a[href*="join/promo"]', /* 2026-12-11 实证：待处理邀请就是 promo 直链，href 选最准 */
  'button:has-text("接受家庭邀请")',
  'button:has-text("接受邀请")',
  'a:has-text("接受邀请")',
  'div[role="button"]:has-text("接受邀请")',
  'button:has-text("加入家庭群组")',
  'button:has-text("加入家庭")',
  'a:has-text("加入家庭")',
  'div[role="button"]:has-text("加入家庭")',
  'button:has-text("查看邀请")',
  'a:has-text("查看邀请")',
  'button:has-text("Accept invitation")',
  'button:has-text("Accept")',
  'button:has-text("Join family")',
  'button:has-text("Join the family")',
  'a:has-text("Accept invitation")',
  'div[role="button"]:has-text("Accept invitation")'
];

/** 二次确认：join/t 确认页的「加入这个家人群组」非弹窗按钮 + dialog 兜底（2026-12-11 实证文案） */
const JOIN_CONFIRM = [
  'button:has-text("加入这个家人群组")',
  'button:has-text("加入这个家庭群组")',
  'button:has-text("加入家人群组")',
  'button:has-text("Join this family group")',
  'button:has-text("Join the family group")',
  'button:has-text("Join family group")',
  'div[role="dialog"] button:has-text("接受邀请")',
  'div[role="dialog"] button:has-text("接受")',
  'div[role="dialog"] button:has-text("加入")',
  'div[role="dialog"] button:has-text("确认")',
  'div[role="dialog"] button:has-text("同意")',
  'div[role="dialog"] button:has-text("Accept")',
  'div[role="dialog"] button:has-text("Join")',
  'div[role="dialog"] button:has-text("Confirm")',
  'button:has-text("确认加入")',
  'button:has-text("加入家庭")',
  'button:has-text("Join family")'
];

/** 家庭成员列表容器：用来判断「我是否已经在家庭里」 */
const MEMBER_LIST = [
  '[role="listitem"]',
  'div[role="list"] [role="listitem"]',
  'c-wiz [role="listitem"]',
  'div[role="list"]',
  'ul li[jsname]',
  'family-member-list'
];

/** 文案判定：NEEDLE 风格，中文/英文都覆盖 */
const NEEDLE = {
  /** 已经是家庭成员（成员列表 + 角色标签） */
  inFamily: ['家庭成员', '家庭群组', '你的家庭', '家庭管理员', '管理家庭成员', 'family members', 'family group', 'your family', 'family manager'],
  /** 明确不在任何家庭里 */
  notInFamily: ['您不属于任何家庭群组', '不属于任何家庭', '您还没有加入家庭', '创建一个家庭', '创建家庭', '开始使用家庭', 'create a family', "you're not in a family", 'not part of a family'],
  /** 角色标签（成员列表里自我角色） */
  roleTag: ['管理员', '家庭成员', '成员', '家长', 'manager', 'admin', 'member', 'parent'],
  /** 接受成功 */
  joined: ['已加入家庭', '已加入', '加入成功', '现在是家庭成员', '接受成功', '邀请已接受', 'you joined', 'joined the family', 'invitation accepted', 'now a member'],
  /** 没有待处理的邀请 */
  noInvite: ['没有待处理的邀请', '没有邀请', '暂无邀请', '邀请已失效', 'no pending invitation', 'no invitations', 'no pending invites'],
  /** 被拒绝 / 邀请失效 */
  rejected: ['无法加入', '加入失败', '邀请已被撤销', '邀请已过期', '邀请已取消', '对方已取消', 'can\'t join', 'couldn\'t join', 'invitation expired', 'invitation was revoked', 'invitation cancelled'],
  /** 已在别的家庭 */
  conflict: ['已属于其他家庭', '已经属于某个家庭', '其他家庭群组', 'already in a family', 'another family'],
  /** 人机验证 */
  captcha: ['reCAPTCHA', 'recaptcha', '不是机器人', 'unusual traffic', 'verify it\'s you', '确认是您本人'],
  /** 会话失效 */
  login: ['accounts.google.com/signin', 'accounts.google.com/v3/signin', '请登录', 'Sign in']
};

/**
 * 邀请一个邮箱加入 Google 家庭。
 * @returns {Promise<{state:string, ok:boolean, detail:string}>}
 */
export async function inviteFamilyMember(account, page, invitee, opts = {}) {
  const cfg = config.family || {};
  const waitMs = opts.waitMs || 12000;

  logger.step(`[${account.email}] 邀请家庭成员 ${invitee}`);

  // 优先直达邀请页，失败回落到家庭详情页
  let landed = false;
  for (const url of [cfg.inviteUrl, cfg.detailsUrl]) {
    try {
      await goto(page, url, { timeout: 45000, tries: 1 });
      landed = true;
      if (/accounts\.google\.com/.test(page.url())) {
        return { state: 'need_login', ok: false, detail: '被重定向到登录页，会话已失效' };
      }
      break;
    } catch (e) {
      logger.warn(`  打开 ${url} 失败: ${e.message}`);
    }
  }
  if (!landed) return { state: 'error', ok: false, detail: '家庭页面打不开' };

  await sleep(1500);
  await dismissPrompts(page, 1);

  const gate = await hasText(page, ['您不属于任何家庭群组', '创建一个家庭', 'Create a family', '开始使用家庭']);
  if (gate) {
    logger.dim('  当前不在家庭中，尝试在邀请页直接建立邀请');
  }

  // 打开邀请表单
  const trigger = await clickFirst(page, INVITE_TRIGGER, { timeout: 12000, label: '邀请入口' });
  if (!trigger) {
    const txt = await pageText(page);
    if (await hasText(page, SUCCESS)) return { state: 'sent', ok: true, detail: '页面已显示邀请成功' };
    if (await hasText(page, LIMIT)) return { state: 'limit', ok: false, detail: '家庭人数已达上限' };
    if (await hasText(page, CONFLICT)) return { state: 'conflict', ok: false, detail: '目标已在其他家庭' };
    await shot(page, account, 'family-no-entry');
    await dumpDom(page, account, 'family-no-entry');
    return { state: 'error', ok: false, detail: `找不到邀请入口（页面 ${txt.length} 字）` };
  }

  await sleep(1200);

  const field = await fillFirst(page, EMAIL_FIELD, invitee, { timeout: 12000, label: '被邀请邮箱' });
  if (!field) {
    await shot(page, account, 'family-no-email-field');
    await dumpDom(page, account, 'family-no-email-field');
    return { state: 'error', ok: false, detail: '找不到邮箱输入框' };
  }

  await sleep(400);
  const sent = await clickFirst(page, SEND_BUTTON, { timeout: 10000, label: '发送邀请' });
  if (!sent) {
    await shot(page, account, 'family-no-send-button');
    await dumpDom(page, account, 'family-no-send-button');
    return { state: 'error', ok: false, detail: '找不到发送按钮' };
  }

  // 等结果
  const deadline = Date.now() + waitMs;
  let result = null;
  while (Date.now() < deadline) {
    await sleep(900);
    const text = await pageText(page);
    if (await hasText(page, SUCCESS)) {
      result = { state: 'sent', ok: true, detail: `邀请已发送给 ${invitee}` };
      break;
    }
    if (await hasText(page, LIMIT)) {
      result = { state: 'limit', ok: false, detail: '家庭人数已达上限' };
      break;
    }
    if (await hasText(page, CONFLICT)) {
      result = { state: 'conflict', ok: false, detail: `${invitee} 已在其他家庭` };
      break;
    }
    if (await hasText(page, ['reCAPTCHA', '不是机器人', 'unusual traffic'])) {
      result = { state: 'captcha', ok: false, detail: '邀请时触发人机验证' };
      break;
    }
    if (await hasText(page, FAIL)) {
      const snippet = text.split('\n').filter((l) => l.trim()).slice(0, 6).join(' / ');
      result = { state: 'rejected', ok: false, detail: `Google 拒绝: ${snippet}` };
      break;
    }
    // 有时会出现二次确认
    const confirm = await clickFirst(
      page,
      ['div[role="dialog"] button:has-text("发送")', 'button:has-text("确认发送")', 'button:has-text("Send")'],
      { timeout: 700, label: '确认发送' }
    );
    if (confirm) await sleep(600);
  }

  if (!result) result = { state: 'unknown', ok: false, detail: '等待邀请结果超时' };

  await shot(page, account, `family-${result.state}`);
  if (result.ok) logger.ok(`[${account.email}] ${result.detail}`);
  else {
    logger.warn(`[${account.email}] 邀请失败: ${result.state} ${result.detail}`);
    await dumpDom(page, account, `family-${result.state}`);
  }
  return result;
}

/**
 * 批量邀请，顺带读取家庭当前人数，便于判断上限。
 */
export async function inviteFamilyBatch(account, page, invitees) {
  const limit = config.family?.perAccountInviteLimit || 5;
  const list = (invitees || []).slice(0, limit);
  const results = [];
  for (const invitee of list) {
    const r = await inviteFamilyMember(account, page, invitee);
    results.push({ invitee, ...r });
    if (r.state === 'need_login' || r.state === 'captcha') break;
    await sleep(1500);
  }
  return results;
}

/** 读取家庭概况（人数 / 是否已在家庭） */
export async function readFamilyOverview(account, page) {
  try {
    await goto(page, config.family?.detailsUrl, { timeout: 40000, tries: 1 });
    await sleep(1200);
    const text = await pageText(page, 6000);
    const memberCount = (text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).length;
    const inFamily = !(await hasText(page, ['您不属于任何家庭群组', 'Create a family', '创建家庭']));
    return { ok: true, inFamily, memberCount, sample: text.slice(0, 400) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/* ------------------------------------------------------------------ *
 * 子号侧：接受家庭邀请
 * ------------------------------------------------------------------ */

/** 只点「cookie 同意」这类安全无关的关闭按钮；绝不碰带「拒绝」字样的按钮 */
const SAFE_DISMISS = [
  'button:has-text("全部拒绝")',
  'button:has-text("Reject all")',
  'button[aria-label="关闭"]',
  'button[aria-label="Close"]'
];

async function safeDismiss(page) {
  const hit = await clickFirst(page, SAFE_DISMISS, { timeout: 1200, label: '关闭 cookie 提示' });
  if (hit) await sleep(400);
  return hit;
}

/**
 * 读「我是否已经在家庭里」：不在家庭的页面有明确文案；
 * 在家庭里则出现成员列表 / 家庭群组文案 / 角色标签。
 */
async function readFamilyEvidence(page, account) {
  const notIn = await hasText(page, NEEDLE.notInFamily);
  if (notIn) return { joined: false, detail: `页面提示不在家庭中（${notIn}）` };

  // 文案先判（一次 evaluate 就够）；文案没命中才去探成员列表，避免轮询里反复等选择器
  const inText = await hasText(page, NEEDLE.inFamily);
  const list = inText ? null : await firstVisible(page, MEMBER_LIST, 600);
  const roleTag = await hasText(page, NEEDLE.roleTag);
  const selfListed = account?.email ? Boolean(await hasText(page, [String(account.email).toLowerCase()])) : false;

  const bits = [];
  if (list) bits.push(`成员列表 ${list}`);
  if (inText) bits.push(`文案「${inText}」`);
  if (roleTag) bits.push(`角色「${roleTag}」`);
  if (selfListed) bits.push('含本账号');

  return { joined: Boolean(list || inText), detail: bits.join(' / ') || '无家庭特征' };
}

/** 统一收尾：截图留证 + 失败时 dumpDom */
async function settle(page, account, result) {
  try {
    await shot(page, account, `family-${result.state}`);
  } catch {
    /* 留证失败不影响判定 */
  }
  if (result.ok) logger.ok(`[${account.email}] ${result.detail}`);
  else {
    logger.warn(`[${account.email}] 接受邀请未完成: ${result.state} ${result.detail}`);
    await dumpDom(page, account, `family-${result.state}`).catch(() => {});
  }
  return result;
}

/**
 * 在子号会话里接受家庭邀请（幂等：已经在家庭里直接返回 joined）。
 *
 * 状态归类：joined | no_invite | rejected | captcha | unknown
 * （conflict「已在别的家庭」归入 rejected，细节写在 detail 里）
 *
 * @returns {Promise<{ok: boolean, state: string, detail: string}>}
 */
export async function acceptFamilyInvite(account, page, opts = {}) {
  const cfg = config.family || {};
  const rawBudget = Number(opts.timeoutMs ?? cfg.acceptTimeoutMs);
  const timeoutMs = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : 30000;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1500, deadline - Date.now());

  logger.step(`[${account.email}] 接受家庭邀请`);

  // 容器子号：multi-sign-in 下页面按 ?authuser=N 寻址——不带参数会作用到 authuser=0 的号
  const withAuthuser = (u) =>
    opts.authuser != null ? `${u}${u.includes('?') ? '&' : '?'}authuser=${opts.authuser}` : u;

  // 1) 打开家庭详情页（打不开再退回邀请页）
  let landed = false;
  for (const url of [cfg.detailsUrl, cfg.inviteUrl].filter(Boolean).map(withAuthuser)) {
    try {
      await goto(page, url, { timeout: 45000, tries: 1 });
      landed = true;
      if (/accounts\.google\.com\/(v3\/)?signin/.test(page.url())) {
        return settle(page, account, { ok: false, state: 'unknown', detail: '被重定向到登录页，会话已失效' });
      }
      break;
    } catch (e) {
      logger.warn(`  打开 ${url} 失败: ${e.message}`);
    }
  }
  if (!landed) return settle(page, account, { ok: false, state: 'unknown', detail: '家庭页面打不开' });

  await sleep(1500);
  await safeDismiss(page);

  // 2) 已经在家庭里就是 joined（重跑幂等）
  const before = await readFamilyEvidence(page, account);
  if (before.joined) {
    return settle(page, account, { ok: true, state: 'joined', detail: `已在家庭群组中（${before.detail}）` });
  }

  // 3) 找「接受邀请 / 加入家庭」入口
  const trigger = await clickFirst(page, JOIN_TRIGGER, { timeout: Math.min(9000, remaining()), label: '接受邀请入口' });
  if (!trigger) {
    if (await hasText(page, NEEDLE.captcha)) return settle(page, account, { ok: false, state: 'captcha', detail: '接受邀请时触发人机验证' });
    if (await hasText(page, NEEDLE.conflict)) return settle(page, account, { ok: false, state: 'rejected', detail: '该账号已在其他家庭群组' });
    if (await hasText(page, NEEDLE.rejected)) return settle(page, account, { ok: false, state: 'rejected', detail: '邀请已失效或被撤销' });
    if (await hasText(page, NEEDLE.joined)) return settle(page, account, { ok: true, state: 'joined', detail: '页面已显示已加入家庭' });
    if (await hasText(page, NEEDLE.noInvite)) return settle(page, account, { ok: false, state: 'no_invite', detail: '没有待处理的家庭邀请' });
    const txt = await pageText(page, 1200);
    return settle(page, account, { ok: false, state: 'unknown', detail: `找不到「接受邀请」入口（页面 ${txt.length} 字）` });
  }

  await sleep(1000);

  // 4) 等结果：接受按钮常在 dialog 里再来一次
  let result = null;
  let confirmClicks = 0;
  while (Date.now() < deadline) {
    await sleep(800);

    /* URL 判定优先于文案（2026-12-11 实证）：join/success = 进了，join/error = 被拒 */
    const cur = page.url();
    if (cur.includes('family/join/success')) {
      result = { ok: true, state: 'joined', detail: '已接受邀请，加入家庭群组（join/success）' };
      break;
    }
    if (cur.includes('family/join/error')) {
      const errTxt = await pageText(page, 300);
      result = { ok: false, state: 'rejected', detail: `加入被拒（join/error）: ${errTxt.slice(0, 160)}` };
      break;
    }
    if (await hasText(page, NEEDLE.captcha)) {
      result = { ok: false, state: 'captcha', detail: '接受邀请时触发人机验证' };
      break;
    }
    if (await hasText(page, NEEDLE.conflict)) {
      result = { ok: false, state: 'rejected', detail: '该账号已在其他家庭群组' };
      break;
    }
    if (await hasText(page, NEEDLE.rejected)) {
      result = { ok: false, state: 'rejected', detail: '邀请已失效 / 被撤销 / 加入被拒' };
      break;
    }
    if (await hasText(page, NEEDLE.joined)) {
      result = { ok: true, state: 'joined', detail: '已接受邀请，加入家庭群组' };
      break;
    }
    const evidence = await readFamilyEvidence(page, account);
    if (evidence.joined) {
      result = { ok: true, state: 'joined', detail: `已加入家庭群组（${evidence.detail}）` };
      break;
    }

    // 二次确认（有就点，没有就继续等）；最多点 3 次，避免死循环里反复点
    if (confirmClicks < 3) {
      const confirm = await clickFirst(page, JOIN_CONFIRM, { timeout: 700, label: '确认接受' });
      if (confirm) {
        confirmClicks += 1;
        await sleep(700);
        continue;
      }
    }

    if (await hasText(page, NEEDLE.noInvite)) {
      result = { ok: false, state: 'no_invite', detail: '没有待处理的家庭邀请' };
      break;
    }
  }

  if (!result) result = { ok: false, state: 'unknown', detail: `等待接受结果超时（${Math.round(timeoutMs / 1000)}s，二次确认 ${confirmClicks} 次）` };
  if (result.state === 'joined' && confirmClicks) result.detail = `${result.detail}（二次确认 ${confirmClicks} 次）`;
  return settle(page, account, result);
}

/* ------------------------------------------------------------------ *
 * 创建家庭组 + 开启 Google One 家庭共享（母号侧）——2026-12-02 实证校准
 *
 * 创建链（yezthjxbsu 无家庭号上一步踩过）：
 *   family/details「Get started」→ family/create「Set up a Family Group」
 *   → family/createconfirmation「Ready to be a family manager?」→ Confirm
 *   createconfirmation 可直达（已验证），直达失败才走完整链
 *
 * 共享开关（mahammadrian796 实证）：
 *   one.google.com/settings → [role="switch"]「Share Google One with family」，
 *   aria-checked 可读状态；开启后 details 页显示「being shared」+ stopgoogleonesharing 链接
 * ------------------------------------------------------------------ */

// 注意：'Your family on Google' 无家庭页也有，不能当已有标记——已有标记只用管理员/删除入口
const CREATE_HINTS = ['Family manager', '家庭管理员', '家庭组管理员', 'Delete Family Group', '删除家庭群组'];
const CREATE_ENTRY = [
  'a[href*="family/createconfirmation"]',
  'a[href*="family/create"]',
  'a:has-text("Get started")',
  'a:has-text("Set up a Family Group")',
  'button:has-text("Get started")',
  'button:has-text("创建家庭群组")',
  'button:has-text("开始使用")'
];
const CREATE_CONFIRM = [
  'button:has-text("Confirm")',
  'button:has-text("确认")',
  'button:has-text("Create")',
  'button:has-text("创建")',
  'div[role="dialog"] button:has-text("Confirm")'
];
const SHARE_SWITCH = [
  '[role="switch"]:has-text("Share Google One with family")',
  '[role="switch"][aria-label*="Share Google One" i]',
  '[role="switch"]:has-text("与家人共享")',
  '[role="switch"]:has-text("与家庭成员共享")'
];
const SHARE_CONFIRM = [
  'div[role="dialog"] button:has-text("Share")',
  'button:has-text("Share")',
  'button:has-text("共享")',
  'button:has-text("开启")',
  'button:has-text("Confirm")',
  'button:has-text("确认")',
  'button:has-text("Continue")',
  'button:has-text("继续")'
];
const SHARED_HINTS = ['being shared with your family', 'This plan is being shared', '与家人共享', '正在与家人共享', 'Stop sharing', '停止共享'];

/** 读「Share Google One with family」开关状态。返回 true/false/null（没找到开关） */
async function readShareSwitch(page) {
  return page
    .evaluate(() => {
      const els = [...document.querySelectorAll('[role="switch"]')];
      const el = els.find((e) => /share google one|与家人共享|与家庭成员共享/i.test(`${e.innerText || ''} ${e.getAttribute('aria-label') || ''}`));
      return el ? el.getAttribute('aria-checked') === 'true' : null;
    })
    .catch(() => null);
}

/** details 页共享文案判读：'being shared'/'Stop sharing' 链接出现=已开 */
async function readSharedEvidence(page) {
  const link = await page
    .evaluate(() => !!document.querySelector('a[href*="stopgoogleonesharing"], a[href*="googleonesharing"]'))
    .catch(() => false);
  if (link) return true;
  return hasText(page, SHARED_HINTS);
}

/**
 * 创建家庭组（幂等）。返回 {ok,state:'created'|'already'|...,detail}
 * 顺序：details 判已有 → 直达 createconfirmation → 重验证门 → Confirm → 回 details 复核
 */
export async function createFamilyGroup(account, page) {
  logger.step(`[${account.email}] 开启家庭组`);
  await goto(page, 'https://myaccount.google.com/family/details', { timeout: 45000, tries: 1 });
  await sleep(2500);
  if (/accounts\.google\.com\/(v3\/)?signin/.test(page.url())) {
    return { ok: false, state: 'need_login', detail: '被重定向到登录页，会话已失效' };
  }
  // 已有家庭 = 管理员标记（Family manager/删除家庭入口）且无创建入口
  if (await hasText(page, CREATE_HINTS)) {
    const createEntry = await page.evaluate(() => !!document.querySelector('a[href*="family/create"]')).catch(() => false);
    if (!createEntry) {
      return { ok: true, state: 'already', detail: '已有家庭组（管理员身份）' };
    }
  }

  // 直达确认页（无家庭的号实测可直达）
  await goto(page, 'https://myaccount.google.com/family/createconfirmation', { timeout: 45000, tries: 1 }).catch(() => {});
  await sleep(2000);

  // 重验证门（创建是敏感操作，可能撞 challenge/pwd|totp|selection）
  for (let i = 0; i < 3 && /challenge\//.test(page.url()); i++) {
    const g = await passReauthGate(account, page);
    if (!g.ok) return { ok: false, state: 'reauth_failed', detail: `创建撞重验证未过: ${g.detail || '?'}` };
  }

  let confirmed = await clickFirst(page, CREATE_CONFIRM, { timeout: 8000, label: '确认创建家庭组' });
  if (!confirmed) {
    // 直达页没渲染出确认按钮——走完整链兜底
    logger.dim('  直达确认页无效，走完整链: details→create→createconfirmation');
    await goto(page, 'https://myaccount.google.com/family/details', { timeout: 40000, tries: 1 }).catch(() => {});
    await sleep(1800);
    await clickFirst(page, CREATE_ENTRY, { timeout: 8000, label: 'Get started' });
    await sleep(2000);
    await clickFirst(page, ['a:has-text("Set up a Family Group")', 'button:has-text("Set up a Family Group")'], { timeout: 8000, label: 'Set up' });
    await sleep(2000);
    for (let i = 0; i < 3 && /challenge\//.test(page.url()); i++) {
      const g = await passReauthGate(account, page);
      if (!g.ok) return { ok: false, state: 'reauth_failed', detail: `创建撞重验证未过: ${g.detail || '?'}` };
    }
    confirmed = await clickFirst(page, CREATE_CONFIRM, { timeout: 8000, label: '确认创建家庭组' });
  }
  if (!confirmed) {
    await shot(page, account, 'family-create-no-confirm');
    await dumpDom(page, account, 'family-create-no-confirm');
    return { ok: false, state: 'no_confirm', detail: '找不到创建确认按钮（页面结构不符）' };
  }

  // 等回 details 并验证管理员标记
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(1200);
    if (/family\/details/.test(page.url()) && (await hasText(page, ['Family manager', '家庭管理员', '家庭组管理员']))) {
      return { ok: true, state: 'created', detail: '家庭组已创建（本人为管理员）' };
    }
    if (await hasText(page, ['already in a family', '已在其他家庭', '已属于其他家庭', '12 months', '一年'])) {
      return { ok: false, state: 'ineligible', detail: '创建被拒：已在其他家庭或 12 个月冷却期' };
    }
    if (/challenge\//.test(page.url())) {
      const g = await passReauthGate(account, page);
      if (!g.ok) return { ok: false, state: 'reauth_failed', detail: `创建后撞重验证未过: ${g.detail || '?'}` };
    }
  }
  // 兜底：回 details 看管理员标记出现没
  await goto(page, 'https://myaccount.google.com/family/details', { timeout: 40000, tries: 1 }).catch(() => {});
  await sleep(2500);
  if (await hasText(page, ['Family manager', '家庭管理员', '家庭组管理员'])) {
    return { ok: true, state: 'created', detail: '家庭组已创建（details 复核确认）' };
  }
  await shot(page, account, 'family-create-unverified');
  return { ok: false, state: 'unknown', detail: '点了 Confirm 但 details 页未见管理员标记（状态存疑）' };
}

/**
 * 开启 Google One 家庭共享（幂等）。返回 {ok,state:'enabled'|'already'|'no_plan'|...,detail}
 * one.google.com/settings 开关为权威路径；details 页「being shared」为复核证据。
 */
export async function enableOneSharing(account, page) {
  logger.step(`[${account.email}] 开启 Google One 家庭共享`);
  await goto(page, 'https://one.google.com/settings', { timeout: 45000, tries: 1 });
  await sleep(3500);
  if (/accounts\.google\.com\/(v3\/)?signin/.test(page.url())) {
    return { ok: false, state: 'need_login', detail: '被重定向到登录页，会话已失效' };
  }

  let cur = await readShareSwitch(page);
  if (cur === true) return { ok: true, state: 'already', detail: '共享已开启（switch 已勾选）' };
  if (cur === null) {
    // 没开关 = 页面结构不符或没 Google One 资格；回 details 看共享文案再定论
    await goto(page, 'https://myaccount.google.com/family/details', { timeout: 40000, tries: 1 }).catch(() => {});
    await sleep(2500);
    if (await readSharedEvidence(page)) return { ok: true, state: 'already', detail: '共享已开启（details 复核确认）' };
    await shot(page, account, 'family-share-no-switch');
    return { ok: false, state: 'no_plan', detail: 'one.google.com 找不到共享开关（无 Google One 套餐/页面结构变化）' };
  }

  // 开关存在且未勾 → evaluate 精确点中那个 switch（设置页有一堆开关，误点=改错设置）
  const flipped = await page
    .evaluate(() => {
      const els = [...document.querySelectorAll('[role="switch"]')];
      const el = els.find((e) => /share google one|与家人共享|与家庭成员共享/i.test(`${e.innerText || ''} ${e.getAttribute('aria-label') || ''}`));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })
    .catch(() => false);
  if (!flipped) {
    // evaluate 失手才退回选择器点击（候选不含裸 div[role="switch"]，防误点别的开关）
    const alt = await clickFirst(page, SHARE_SWITCH, { timeout: 6000, label: '共享开关' });
    if (!alt) {
      await shot(page, account, 'family-share-no-click');
      return { ok: false, state: 'error', detail: '找到共享开关但点击失败' };
    }
  }
  await sleep(1500);
  // 确认弹窗（有就点）；可能需要重验证门（改共享=敏感操作）
  const confirm = await clickFirst(page, SHARE_CONFIRM, { timeout: 5000, label: '确认开启共享' });
  if (confirm) await sleep(1500);
  for (let i = 0; i < 3 && /challenge\//.test(page.url()); i++) {
    const g = await passReauthGate(account, page);
    if (!g.ok) return { ok: false, state: 'reauth_failed', detail: `开共享撞重验证未过: ${g.detail || '?'}` };
  }

  // 复核：开关态 或 details 页共享文案
  cur = await readShareSwitch(page);
  if (cur === true) return { ok: true, state: 'enabled', detail: '已开启共享（switch 复核勾选）' };
  await goto(page, 'https://myaccount.google.com/family/details', { timeout: 40000, tries: 1 }).catch(() => {});
  await sleep(2500);
  if (await readSharedEvidence(page)) return { ok: true, state: 'enabled', detail: '已开启共享（details 复核确认）' };
  await shot(page, account, 'family-share-unverified');
  return { ok: false, state: 'unknown', detail: '点了开关但复核未见共享生效（状态存疑）' };
}

/* ------------------------------------------------------------------ *
 * 移除家庭成员（母号侧）——2026-12-02 实证校准
 *
 * 流程（在真实母号上一步步踩过）：
 *   1. family/details：每个成员是 a[href*="family/member/g/<id>"]，文本「名字 | Member」
 *   2. 成员详情页有 "Remove member" 按钮 → 跳转 family/remove/g/<id>
 *   3. **重新验证门**（Google 对敏感操作的 rapt 校验）：challenge/pwd → challenge/totp
 *      rapt 有效期内会跳过此门，所以实现上按「遇到才处理」写
 *   4. 确认页 "Remove family member?" + Cancel/Remove 两键
 *   5. 点 Remove 后回详情页，成员消失
 * ------------------------------------------------------------------ */

const MEMBER_REMOVE_BTN = [
  'button:has-text("Remove member")',
  'button:has-text("移除成员")',
  'button:has-text("移除家庭成员")'
];
const REMOVE_CONFIRM_BTN = [
  'button:has-text("Remove")',
  'button:has-text("移除")',
  'button:has-text("确认移除")'
];
const NEXT_BTN = [
  'button:has-text("Next")',
  'button:has-text("下一步")',
  '#passwordNext',
  '#totpNext'
];

/** 重新验证门：密码 → TOTP（顺序实测如此；缺哪关跳哪关）。返回 true=通过/没遇到门 */
async function passReauthGate(account, page, { rounds = 8 } = {}) {
  const { totp } = await import('../totp.js');
  for (let i = 0; i < rounds; i++) {
    const url = page.url();
    if (!/accounts\.google\.com/.test(url)) return { ok: true }; // 已过门回到 myaccount
    if (/challenge\/pwd/.test(url)) {
      const f = await fillFirst(page, ['input[type="password"]'], account.password || '', { timeout: 9000, label: '重验证密码' });
      if (!f) return { ok: false, detail: '密码验证页找不到输入框' };
      if (!account.password) return { ok: false, detail: '账号没有存密码，过不了重验证门' };
      await clickFirst(page, NEXT_BTN, { timeout: 5000, label: '密码页 Next' });
      // 显式等 URL 离开本关：跳转途中 URL 没变会被循环误判成「新一关」重复填（实证踩过：
      // 填完 TOTP 页面正在跳确认页，循环又按 totp 关重填，撞导航上下文报 fill 失败）
      await page.waitForURL((u) => !u.href.includes('challenge/pwd'), { timeout: 12000 }).catch(() => {});
      await sleep(1500);
      continue;
    }
    if (/challenge\/(totp|otp)/.test(url)) {
      if (!account.totp) return { ok: false, detail: '触发 TOTP 验证但账号没存 2FA 密钥' };
      // firstVisible 返回的是选择器字符串不是元素——填内容必须用 fillFirst（2026-12-02 踩过）
      const code = totp(account.totp);
      const filled = await fillFirst(
        page,
        ['input[type="tel"]', 'input[inputmode="numeric"]', 'input[autocomplete="one-time-code"]', 'input[type="text"]'],
        String(code),
        { timeout: 9000, label: 'TOTP 验证码' }
      );
      if (!filled) return { ok: false, detail: 'TOTP 验证页找不到输入框' };
      await sleep(300);
      await clickFirst(page, NEXT_BTN, { timeout: 5000, label: 'TOTP 页 Next' });
      // 码错会留在本关（下轮拿新码重填）；码对就等跳走。waitForURL 覆盖两种分支
      await page.waitForURL((u) => !u.href.includes('challenge/totp') && !u.href.includes('challenge/otp'), { timeout: 12000 }).catch(() => {});
      await sleep(1500);
      continue;
    }
    // 2FA 方式选择页：自动点「Google 身份验证器应用」落到 totp 挑战（challengetype="6" 为 TOTP 恒定枚举）
    if (/challenge\/selection/.test(url)) {
      const picked = await clickFirst(
        page,
        [
          '[data-challengetype="6"][role="link"]',
          '[data-challengetype="6"]',
          'button:has-text("Google Authenticator")',
          '[role="button"]:has-text("Authenticator")',
          '[role="link"]:has-text("Authenticator")',
          'li:has-text("Authenticator")',
          'button:has-text("身份验证器")',
          '[role="button"]:has-text("身份验证器")',
          '[role="link"]:has-text("身份验证器")',
          'li:has-text("身份验证器")'
        ],
        { timeout: 6000, label: '身份验证器选项' }
      );
      if (picked) {
        await page.waitForURL((u) => !u.href.includes('challenge/selection'), { timeout: 10000 }).catch(() => {});
        await sleep(1000);
      }
      continue;
    }
    // 非 TOTP 重验证页（如 challenge/dp 手机提示）：若有 totp 则自动点「试试其他方式」切往 selection
    if (account?.totp && /challenge\/(dp|pk|sk|az|ipp|bc)/.test(url)) {
      const sw = await clickFirst(
        page,
        [
          'button:has-text("试试其他方式")',
          'button:has-text("Try another way")',
          '[role="button"]:has-text("试试其他方式")',
          '[role="button"]:has-text("Try another way")',
          '[role="link"]:has-text("试试其他方式")',
          '[role="link"]:has-text("Try another way")',
          '[data-action="selectchallenge"]'
        ],
        { timeout: 4500, label: '试试其他方式' }
      );
      if (sw) {
        await page.waitForURL((u) => /challenge\/(selection|totp|otp)/.test(u.href), { timeout: 8000 }).catch(() => {});
        await sleep(1000);
        continue;
      }
    }
    // 其他 challenge 类型（设备确认/手机通知等）自动化过不了
    if (/challenge\//.test(url)) {
      return { ok: false, detail: `遇到不支持的重验证类型: ${url.match(/challenge\/[a-z]+/)?.[0] || url.slice(-40)}` };
    }
    await sleep(1200); // 过渡页等它跳
  }
  return { ok: /accounts\.google\.com/.test(page.url()) === false, detail: '重验证轮次耗尽' };
}

/** 找成员锚点：details 页上按名字精确匹配，返回 {name, href}。找不到返回 null */
async function findMemberLink(page, name) {
  return page.evaluate((target) => {
    const as = [...document.querySelectorAll('a[href*="family/member/"]')];
    for (const a of as) {
      const lines = (a.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean);
      if (lines[0] === target) return { name: lines[0], href: (a.href || '').split('?')[0] };
    }
    return null;
  }, name);
}

/**
 * 移除家庭成员。
 * @param memberRef {name?: string, href?: string} —— href 精准优先，name 走 details 页现场匹配
 * @param opts.dryRun 走到确认页就停（不点 Remove），供链路自检
 * 返回 {state, ok, detail}  state: removed|not_found|auth_failed|error|ready
 */
export async function removeFamilyMember(account, page, memberRef = {}, opts = {}) {
  const name = String(memberRef.name || '').trim();
  let href = String(memberRef.href || '').trim();
  if (!name && !href) return { state: 'error', ok: false, detail: '缺少成员标识（name 或 href）' };

  logger.step(`[${account.email}] 移除家庭成员 ${name || href}`);

  // 1) 只有名字时先到 details 页解析出 href
  if (!href) {
    await goto(page, config.family?.detailsUrl, { timeout: 45000, tries: 1 });
    await sleep(2000);
    if (/accounts\.google\.com/.test(page.url())) return { state: 'auth_failed', ok: false, detail: '被重定向到登录页' };
    const found = await findMemberLink(page, name);
    if (!found) {
      await shot(page, account, 'familyrm-notfound');
      return { state: 'not_found', ok: false, detail: `详情页找不到成员「${name}」` };
    }
    href = found.href;
  }

  // 2) 成员详情页 → 点 Remove member
  await goto(page, href, { timeout: 45000, tries: 1 });
  await sleep(2000);

  /* 身份核验（2026-12-05 zeolrgqdxuaq 错配案）：成员页主体唯一可见邮箱 = 页主本人。
     给了目标邮箱就必须核验——页面主人不是目标 = ID 错配/档案错乱的铁证，
     继续点下去移除的是别人（曾差点把母号自己当目标移除）。fail-closed。 */
  const targetEmail = String(memberRef.email || (name.includes('@') ? name : '')).trim();
  if (targetEmail) {
    const ownerEmail = await page.evaluate(() => {
      const vis = (e) => {
        try {
          if (!e || !e.getClientRects().length) return false;
          const s = getComputedStyle(e);
          return s.display !== 'none' && s.visibility !== 'hidden';
        } catch { return false; }
      };
      const main = document.querySelector('[role="main"]') || document.body;
      for (const el of main.querySelectorAll('p,div,span,h1,h2')) {
        const t = (el.textContent || '').trim();
        if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(t) && el.children.length === 0 && vis(el)) return t.toLowerCase();
      }
      return '';
    }).catch(() => '');
    if (ownerEmail && !sameGoogleAccount(ownerEmail, targetEmail)) {
      await shot(page, account, 'familyrm-mismatch');
      return { state: 'error', ok: false, detail: `成员页身份核验失败：页面主人是 ${ownerEmail} 不是 ${targetEmail}（memberId 错配，已中止防误杀）` };
    }
  }

  const clicked = await clickFirst(page, MEMBER_REMOVE_BTN, { timeout: 9000, label: 'Remove member' });
  if (!clicked) {
    await shot(page, account, 'familyrm-no-remove-btn');
    await dumpDom(page, account, 'familyrm-no-remove-btn');
    /* Delete Family Group 按钮 = 家庭管理员自己页面的专属元素（普通成员页没有——
       管理员不能移除自己，只能删整个家庭组）。走错到这里 = memberId 错配开了母号的页，
       是 error 不是"成员缺席"——zeolrgqdxuaq 错配案实证，绝不可幂等当成已移除。 */
    const overviewFallback = await page.evaluate(() => {
      const vis = (e) => {
        try {
          if (!e || !e.getClientRects().length) return false;
          const s = getComputedStyle(e);
          return s.display !== 'none' && s.visibility !== 'hidden';
        } catch { return false; }
      };
      return [...document.querySelectorAll('button')].some(
        (b) => vis(b) && /delete family group|删除家庭群组|刪除家庭群組/i.test(b.innerText || '')
      );
    }).catch(() => false);
    if (overviewFallback) {
      return { state: 'error', ok: false, detail: '打开的是家庭管理员自己的页面（无 Remove member 属正常）——memberId 错配，已中止防误杀' };
    }
    return { state: 'error', ok: false, detail: '成员页找不到 Remove member 按钮' };
  }
  await sleep(3500);

  // 3) 重验证门（rapt 有效时整关跳过）
  const gate = await passReauthGate(account, page);
  if (!gate.ok) {
    await shot(page, account, 'familyrm-authgate');
    return { state: 'auth_failed', ok: false, detail: gate.detail || '重验证未通过' };
  }

  // 4) 应已落在 family/remove/g/<id> 确认页
  await sleep(2000);
  const onConfirm = /family\/remove\//.test(page.url()) || (await hasText(page, ['Remove family member', '移除家庭成员', '移除家庭']));
  if (!onConfirm) {
    await shot(page, account, 'familyrm-no-confirm');
    await dumpDom(page, account, 'familyrm-no-confirm');
    return { state: 'error', ok: false, detail: `没到确认页（${page.url().slice(0, 80)}）` };
  }
  if (opts.dryRun) {
    logger.ok(`[${account.email}] dryRun 已到确认页: ${name || href}`);
    return { state: 'ready', ok: true, detail: '已到确认页（dryRun 未执行移除）' };
  }

  // 5) 点 Remove —— 确认按钮在文本上与 Cancel 并列，选最后一个匹配（实证 Remove 在右）
  const confirmed = await clickFirst(page, REMOVE_CONFIRM_BTN, { timeout: 8000, label: '确认 Remove' });
  if (!confirmed) {
    await shot(page, account, 'familyrm-confirm-miss');
    return { state: 'error', ok: false, detail: '确认页找不到 Remove 按钮' };
  }
  await sleep(4000);

  // 6) 复核：回 details 页确认成员确实没了（不依赖中间 UI 文案）
  await goto(page, config.family?.detailsUrl, { timeout: 45000, tries: 1 });
  await sleep(2500);
  const still = await findMemberLink(page, name || '__nomatch__');
  const stillByHref = await page.evaluate(
    (h) => Boolean([...document.querySelectorAll('a[href*="family/member/"]')].find((a) => (a.href || '').split('?')[0] === h)),
    href
  );
  if (!still && !stillByHref) {
    logger.ok(`[${account.email}] 成员已移除: ${name || href}`);
    return { state: 'removed', ok: true, detail: `已移除 ${name || href}` };
  }
  await shot(page, account, 'familyrm-still-there');
  return { state: 'error', ok: false, detail: '点了移除但成员还在列表里（可能被拦截）' };
}
