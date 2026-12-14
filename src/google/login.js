import path from 'node:path';
import { sameGoogleAccount, canonGoogleEmail } from '../util/gmail.js';
import { config, abs } from '../config.js';
import { sleep, ensureDir, stamp, writeJsonAtomic } from '../util/fsx.js';
import { logger } from '../util/log.js';
import { secretFromUri, totpRemaining, describe, candidates } from '../totp.js';
import { clickFirst, fillFirst, goto, pageText, waitAny, hasText, dismissPrompts, shot, dumpDom } from './common.js';
import { probeLogin, cookieFingerprint, saveStorageState, logoutGoogle, readSignedInEmail, readSignedInEmails, listBrowserAccountsProto } from './session.js';
import { verifyContainerAccount, unconfirmedSession } from './container-identity.js';
import { downgradeQr, isQrChallengeUrl } from './qr-downgrade.js';
import { runSmsVerification } from './sms-verify.js';

/* ------------------------------------------------------------------ *
 * 选择器以 2026-12 实测抓取的登录页 DOM 为准。
 * 证据（只读）：docs/GOOGLE-SELECTORS.md、docs/google-dom/signin-v2-identifier.json、
 *               docs/google-dom/_verify.txt（29 条候选逐条实测，HIT 复核 18/18）
 *
 * 实测要点（改之前先读完，别再凭记忆补串）：
 *   1) Google 已把登录页从 /signin/v2/identifier 迁到 /v3/signin/identifier，
 *      flowName 也从 GlifWebSignIn 变成 WebLiteSignIn：config 里的 signInUrl 仍写 v2，
 *      服务端会 302 改写成 v3，判「在登录页」只认路径，v2/v3 都算。
 *   2) 登录首页 8 个 input 里**没有** type="email"；邮箱框是 type="text"、
 *      id="identifierId"、name="identifier"、jsname="Ufn6O"、autocomplete="username"。
 *      所以 emailInput[0] 用 input[autocomplete="username"]，type="email" 是 0 命中的死候选，删掉。
 *   3) 主按钮 #identifierNext **自身就是 <button>**（name="action" value="1" jsname="Njthtb"，无 type 属性），
 *      内部没有 button 子节点 → `X button` 形态结构性失效（#identifierNext / #passwordNext / #totpNext 三条均如此）。
 *   4) hiddenPassword 是反自动填充的**诱饵框**：type="password"、name="hiddenPassword"、
 *      jsname="RHeR4d"、**aria-hidden="true"**、tabindex="-1"、不可见。
 *      因此密码候选第一条必须保留 `input[type="password"]:not([aria-hidden="true"])`：
 *      它**正确排除**了诱饵（0 命中），而裸 `input[type="password"]` 只会命中诱饵。
 *      **不要**把裸选择器提前，也**不要**删掉这条 aria-hidden 排除——它是唯一挡在诱饵前面的东西。
 *   5) `button:has-text("下一步")` 只能留在 emailNext：在登录首页它会命中 #identifierNext，
 *      放进 passwordNext / totpNext 就会「步骤错位时直接把邮箱提交掉」，这种误命中比 MISS 更难查。
 *      跨步骤提交按钮一律先按 id/属性定位，纯文案候选放在最后并用 stepNextCandidates() 做步骤闸门。
 *   6) 英文文案候选 has-text("Next") 恒为死候选：流程固定 hl=zh-CN，页面没有英文按钮文案，已全部删除。
 *   7) accountTile 组实测 3/3 全灭（data-identifier、PLP4Pd 在 909 KB DOM 中出现 0 次），
 *      v3 流程里没有账号选择页（accountchooser 未登录直达会被 302 回 identifier），该组已删除。
 *      loginGoogleInner 里遗留的 inline 账号磁贴点击分支只作兜底，不依赖 SEL。
 *   8) totpInput 6 条 UNVERIFIABLE：TOTP 页要登录后才出现，本轮无证据。
 *      保留原候选、不加猜测项，等 artifacts 里的 dumpDom 反推后再定。
 * ------------------------------------------------------------------ */

/** 登录页路径，兼容 /signin/identifier 与 /v3/signin/identifier（实测 v2 被服务端改写为 v3 + WebLiteSignIn） */
export const LOGIN_SIGNIN_PATH_RE = /(?:v3\/)?signin\/identifier/;

/**
 * 老式 /signin/v2/identifier 的形态：版本段在 signin **之后**，
 * 所以上面的正则（版本段在 signin 之前）匹配不到它，单独列一条。
 * 实测该请求会被 302 改写成 /v3/signin/identifier，这里只为「不写死 v3」兜一层。
 */
const LEGACY_SIGNIN_PATH_RE = /(?:^|\/)signin\/v2\/identifier/;

/** 当前 URL 是否停在「输入邮箱」这一步的登录页（v2/v3 都算） */
export function isLoginPageUrl(rawUrl) {
  const u = parseUrl(rawUrl);
  if (!u) return false;
  if (!/(^|\.)accounts\.google\.com$/.test(u.hostname)) return false;
  return LOGIN_SIGNIN_PATH_RE.test(u.pathname) || LEGACY_SIGNIN_PATH_RE.test(u.pathname);
}

/* AddSession 撞 Google multi-sign-in 上限页（2026-12-14 实证）："You are already signed in
   to the maximum number of accounts...sign out of all Google Accounts...Click Here"。
   那页唯一出口是「签出全部账号」链接——绝不能点（会团灭容器内全部会话）。
   检出后回 session_limit 交调度层标满+改派容器重试。 */
/* 「已达」在账号前（「已达到账号数量上限」）与账号在「已达」前
   （「您登录的账号数已达上限」84jtw17 实证）两种语序都要吃 */
const SESSION_LIMIT_RE = /maximum number of accounts|too many (?:google )?accounts|sign out of all google accounts|(?:已达|达到|超过).{0,10}(?:账号|帳號|帳戶).{0,8}上限|(?:账号|帳號|帳戶)数?量?.{0,4}(?:已达|达到|超过)上限/i;

async function isSessionLimitPage(page) {
  const t = await pageText(page).catch(() => '');
  return SESSION_LIMIT_RE.test(t);
}

const SEL = {
  // 真实属性 autocomplete="username" 来自实测；#identifierId / name="identifier" 为等价冗余
  emailInput: ['input[autocomplete="username"]', '#identifierId', 'input[name="identifier"]'],
  // #identifierNext 本身就是 button；jsname/name+value 是同一元素的结构性兜底
  emailNext: ['#identifierNext', 'button[jsname="Njthtb"]', 'button[name="action"][value="1"]', 'button:has-text("下一步")'],
  // 顺序与设计意图不许动：第一条的 aria-hidden 排除是挡住 hiddenPassword 诱饵的唯一屏障
  passwordInput: ['input[type="password"]:not([aria-hidden="true"])', '#password input[name="Passwd"]', 'input[name="Passwd"]', 'input[type="password"]'],
  // 跨步骤按钮：先 id，再实测属性（Njthtb / name=action value=1），不放大范围文案候选
  passwordNext: ['#passwordNext', 'button[jsname="Njthtb"]', 'button[name="action"][value="1"]'],
  // UNVERIFIABLE：需登录后才出现 TOTP 页，本轮无证据；保留原候选，不凭记忆补串
  totpInput: [
    'input[name="totpPin"]',
    '#totpPin',
    'input[id="idvPin"]',
    'input[aria-label*="验证码"]',
    'input[aria-label*="code" i]',
    'input[type="tel"]'
  ],
  // 最后一条是唯一允许的纯文案兜底，且只在离开 identifier 页时启用（见 stepNextCandidates）
  totpNext: ['#totpNext', 'button[jsname="Njthtb"]', 'button[name="action"][value="1"]', 'button:has-text("验证")'],
  // 2FA 方式选择页（challenge/selection）的「Google 身份验证器应用」选项：
  // 活体实证（2026-12-04 maruyama10140960 选择页 DOM）：
  //   data-challengetype="6" 恒为 Google Authenticator（TOTP）标准枚举值（跨账号、跨语言不变），
  //   而 data-challengeid 是账号内序号（maruyama 上 cid=2 为验证器、cid=6 为短信），故优先匹配 challengetype="6"。
  authenticatorPick: [
    '[data-challengetype="6"][role="link"]',
    '[data-challengetype="6"]',
    '[role="link"]:has-text("Google Authenticator")',
    '[role="button"]:has-text("Google Authenticator")',
    'button:has-text("Google Authenticator")',
    'li:has-text("Google Authenticator")',
    '[role="link"]:has-text("身份验证器")',
    '[role="button"]:has-text("身份验证器")',
    'button:has-text("身份验证器")',
    'li:has-text("身份验证器")',
    '[role="link"]:has-text("Authenticator app")',
    '[data-challengeid="2"][role="link"]'
  ],
  // 2FA / 登录验证方式选择页（challenge/selection）的「确认您的辅助邮箱」选项：
  // data-challengetype="12" 为 Google KPE（Knowledge Proof Email：输入完整辅助邮箱，无需收邮件验证码）。
  recoveryEmailPick: [
    '[data-challengetype="12"][role="link"]',
    '[data-challengetype="12"]',
    '[role="link"]:has-text("Confirm your recovery email")',
    '[role="button"]:has-text("Confirm your recovery email")',
    'li:has-text("Confirm your recovery email")',
    '[role="link"]:has-text("确认您的辅助邮箱")',
    '[role="button"]:has-text("确认您的辅助邮箱")',
    'li:has-text("确认您的辅助邮箱")',
    '[role="link"]:has-text("确认您的恢复邮箱")',
    'li:has-text("确认您的恢复邮箱")',
    '[role="link"]:has-text("確認您的備援電子郵件")',
    'li:has-text("確認您的備援電子郵件")'
  ],
  // 辅助邮箱确认页（/challenge/kpe）输入框与提交按钮
  recoveryEmailInput: [
    'input#knowledge-preregistered-email-response',
    'input[name="knowledgePreregisteredEmailResponse"]',
    'input[aria-label*="辅助邮箱"]',
    'input[aria-label*="恢复邮箱"]',
    'input[aria-label*="recovery email" i]',
    'input[type="email"]'
  ],
  recoveryEmailNext: [
    'button[jsname="Njthtb"]',
    'button[name="action"][value="1"]',
    'button[type="submit"]',
    'button:has-text("下一步")'
  ],
  // 默认落入非 TOTP / 非辅助邮箱验证页（如 challenge/dp 手机点按「是」、challenge/pk 通行密钥等）时切往 selection 页的入口
  tryAnotherWay: [
    'button:has-text("试试其他方式")',
    'button:has-text("Try another way")',
    'button:has-text("改用其他方式")',
    'button:has-text("其他验证方式")',
    '[role="button"]:has-text("试试其他方式")',
    '[role="button"]:has-text("Try another way")',
    '[role="link"]:has-text("试试其他方式")',
    '[role="link"]:has-text("Try another way")',
    '[data-action="selectchallenge"]'
  ]
};

/**
 * 2FA 方式选择页判定：URL 判据优先；v3 SPA 内容先于 URL 渲染——URL 滞后的
   那一拍用内容特征兜底：选择页会有多个可见 [data-challengeid] 选项并存
   （实证：cid=2 身份验证器 / cid=8 短信 / cid=3 备用码），单一挑战页只有一个容器。
   不判会撞竞态：verifyPage 硬退出抢在 selection URL 出现前杀死流程（hadja 实证）。 */
async function selectionVisible(page) {
  if (/\/challenge\/selection/.test(page.url() || '')) return true;
  return (await page.locator('[data-challengeid]:visible').count().catch(() => 0)) >= 2;
}

/**
 * 跨步骤提交按钮的步骤闸门：还在 identifier 页时，只留本条步骤专属 id 候选。
 * 目的：防止 button[jsname="Njthtb"] / name=action / 纯文案候选在错位时点到「下一步」提交邮箱。
 */
function stepNextCandidates(list, rawUrl) {
  if (!isLoginPageUrl(rawUrl)) return list;
  return list.filter((s) => !/Njthtb|name="action"|has-text\("下一步"\)/.test(s));
}

const NEEDLE = {
  badPassword: ['密码不正确', '您输入的密码不正确', 'Wrong password', 'Incorrect password', '密码错误'],
  noAccount: ['找不到您的 Google 账号', '找不到该 Google 账号', 'Couldn\'t find your Google Account', '输入有效的电子邮件'],
  blocked: [
    '此浏览器或应用可能不安全',
    'This browser or app may not be secure',
    '无法验证此浏览器',
    'Couldn\'t sign you in',
    '无法让您登录'
  ],
  suspended: ['您的账号已停用', 'Account disabled', '账号已被停用', '您的账号已被暂停'],
  suspicious: ['异常活动', 'unusual activity', '可疑活动', '为了帮助保护您的账号'],
  verify: [
    '确认是您本人',
    'Verify it',
    'Verify it\'s you',
    '使用您的手机',
    '检查您的手机',
    '两步验证',
    '2-Step Verification',
    '输入您收到的验证码',
    '安全检查',
    'Security check'
  ],
  captcha: ['输入您看到的字符', 'unusual traffic', '异常流量', '不是机器人', '确认您不是机器人'],
  /**
   * 人工挑战页（reCAPTCHA / 音频挑战）的判据。
   *
   * 现场证据 2026-12（真实登录 22:37:24 抓到的 DOM）：
   *   https://accounts.google.com/v3/signin/rejected?…&idnf=<mail>&rhlk=le&rrk=46
   *   页面里是 input#ca（aria-label="输入您听到或看到的文字"）+ 音频挑战按钮 + 下一步，
   *   **不是**「此浏览器或应用可能不安全」那种封禁页。旧逻辑先按 URL 判 blocked，
   *   把这页错判成 blocked 并打出「密码步骤前被拦下」。所以 captcha 判定必须排在 URL 拦截之前。
   *
   * 后半段是选择器级判据的文本形态：aria-label / id 不在 body.innerText 里，
   * captchaDomHints() 探到就把选择器原文拼进待匹配文本，这里靠同名字符串命中。
   */
  captchaPage: [
    '输入您听到或看到的文字',
    '听到或看到',
    '输入您听到的数字',
    '认真倾听',
    'Enter the text you hear or see',
    'Type the text you hear or see',
    'audio challenge',
    'input#ca',
    'input[name="ca"]',
    '[aria-label*="听到"]',
    '[aria-label*="hear" i]'
  ],
  otpPage: ['身份验证器', 'Authenticator', '输入验证码', 'Enter the code', '获取验证码']
};

/** 验证码页的选择器级判据（正文 innerText 看不到 aria-label / id，必须单独探 DOM） */
const CAPTCHA_SELECTORS = ['input#ca', 'input[name="ca"]', '[aria-label*="听到"]', '[aria-label*="hear" i]'];

/* 2FA/辅助输入探针（otp 守卫用）：TOTP 码框 + 辅助邮箱框 + 2FA 方式选项——
   与 SEL.* 保持同集，可见性判定同 CAPTCHA_SELECTORS 路径。 */
const OTP_HINT_SELECTORS = [
  'input[name="totpPin"]', '#totpPin', 'input[id="idvPin"]',
  'input[aria-label*="验证码"]', 'input[aria-label*="code" i]', 'input[type="tel"]',
  'input#knowledge-preregistered-email-response', 'input[name="knowledgePreregisteredEmailResponse"]',
  'input[aria-label*="辅助邮箱"]', 'input[aria-label*="恢复邮箱"]', 'input[aria-label*="recovery email" i]',
  '[data-challengetype="6"]', '[data-challengetype="12"]'
];

function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * 页面状态分类（纯函数，只依赖入参，方便被测试脚本按源码提取后回归）。
 *
 * @param {string} rawUrl
 * @param {string} text                  body.innerText（pageText 的产出）
 * @param {string|{captcha?:boolean}} [domHint]
 *        DOM 探测结果：captchaDomHints() 返回的字符串，或 `{ captcha: true }`。
 *        input 的 aria-label / id 不进 innerText，只能靠这条补。
 *
 * 判定顺序（captcha 必须压在 URL 拦截判断前面，依据 2026-12 现场 DOM）：
 *   1) myaccount.google.com                     → logged_in
 *   2) www.google.com/account/about             → logged_out（营销页兜底）
 *   3) URL 含 rejected|blocked 且命中 captcha 特征/选择器 → captcha
 *   4) 纯 URL rejected|blocked（无任何 captcha 特征）     → blocked
 *   5) 其余按内容 NEEDLE 依次判（bad_password / no_account / suspended / captcha / blocked / verify）
 */
function classify(rawUrl, text, domHint) {
  const hintText = typeof domHint === 'string' ? domHint : (domHint && typeof domHint === 'object' && typeof domHint.text === 'string' ? domHint.text : '');
  const hintCaptcha = Boolean(domHint && typeof domHint === 'object' && domHint.captcha === true);
  const low = ((text || '') + (hintText ? `\n${hintText}` : '')).toLowerCase();
  const has = (arr) => arr.some((n) => low.includes(String(n).toLowerCase()));

  // 必须按 host/path 判断：被拒页的 query 里会带 continue=myaccount.google.com
  const u = parseUrl(rawUrl);
  const host = u?.hostname || '';
  const path = u?.pathname || '';

  // 1) 已登录
  if (/(^|\.)myaccount\.google\.com$/.test(host)) return { state: 'logged_in' };
  // Google 登录后资料补全页（gds.google.com：设置手机号 recoveryoptions / 家庭住址 homeaddress 等）：
  // 落在该域说明凭据与 2FA 已通过，必须交给跳过逻辑（Cancel/Skip/Not now）或会话协议复核，绝不能误判成验证墙判死！
  if (/(^|\.)gds\.google\.com$/.test(host)) return { state: 'post_login_prompt' };

  // 2) 未登录访问 myaccount 实测不会停在 myaccount 域，而是 302 到营销页
  //   https://myaccount.google.com/  ->  https://www.google.com/account/about/?hl=zh-CN
  // 该页正文含「安全检查」（NEEDLE.verify）和「可疑活动」（NEEDLE.suspicious），
  // 照常走 NEEDLE 会被误判成 needs_verification。这里按 URL 先定死「未登录」，
  // 既不能判成 logged_in，也不能落成 unknown。
  if (/^(www\.)?google\.com$/.test(host) && /^\/account\/about/.test(path)) return { state: 'logged_out' };

  // 3) 人工挑战页：URL 是 rejected/blocked，但页面里是验证码 → captcha（不是 blocked）
  const rejectedUrl = host === 'accounts.google.com' && /\/(v3\/)?signin\/(rejected|blocked)/.test(path);
  const captchaSignal = hintCaptcha || has(NEEDLE.captchaPage);
  if (rejectedUrl && captchaSignal) return { state: 'captcha' };

  // 4) 纯 URL 拦截：页面没有任何 captcha 特征，才是真的「被拦下/被拒」
  if (rejectedUrl) return { state: 'blocked' };

  if (host === 'accounts.google.com') {
    // 密码输入页（/v3/signin/challenge/pwd?TL=...&checkConnection...）：
    // 它就是「该填密码了」，必须返回 null 让流程继续走填密码分支。
    // 不排除会被下面的 NEEDLE 命中（密码页正文含「验证您的身份」一类文案），
    // 从而被误判成 captcha，白等 challengeWaitMs 之后报「找不到密码输入框」。
    if (/\/challenge\/pwd/.test(path)) return null;
    // 辅助邮箱确认页（/challenge/kpe）：必须在 Verify-it's-you 复合判据前独立识别，
    // 否则该页含「Verify it's you / 确认是您本人」且无密码框，会被误判为 captcha。
    if (/\/challenge\/kpe(?:\/|$)/.test(path)) return { state: 'recovery_email' };
    // 验证方式选择页（/challenge/selection）：同理先于 Verify-it's-you 拦截，交由主循环自动挑 TOTP / 辅助邮箱。
    if (/\/challenge\/selection(?:\/|$)/.test(path)) return { state: 'needs_verification' };
    // 二维码挑战（/challenge/iap/qrcode 一类）单独标出来，交给 qr-downgrade 处理
    if (isQrChallengeUrl(rawUrl) || /qrcode/i.test(rawUrl || '')) return { state: 'qr_challenge' };
    if (/\/challenge\/(totp|ipp|iap|sk)/.test(path)) return { state: 'otp_required' };
    /* reCAPTCHA 人机挑战墙：URL 确定性判据（hadjia/samia 实证 2026-12-03——
       /v3/signin/challenge/recaptcha 上挂 "Verify it's you" 人机墙）。
       此类页没有 input#ca 文本验证码元素（reCAPTCHA 在 iframe 里），
       旧 captchaPage/选择器判据全部落空，必须靠 URL 一锤定音。 */
    if (/\/challenge\/recaptcha/.test(path)) return { state: 'captcha' };
  }

  const hintObj = domHint && typeof domHint === 'object' ? domHint : null;
  /* 2FA 输入守卫（2026-12-14 用户裁决）：页面有可见 2FA/辅助输入 或 命中 2FA 页
     关键字（otpPage 文案集）= 还在正常验证流程，挑战文案判据一律弃权放行——
     「验证身份/确认是您本人」标题在 TOTP 页上天天出现，文案不可信、输入框才是铁证。 */
  const otp = hintObj?.otp === true || has(NEEDLE.otpPage);

  if (has(NEEDLE.badPassword)) return { state: 'bad_password' };
  if (has(NEEDLE.noAccount)) return { state: 'no_account' };
  if (has(NEEDLE.suspended)) return { state: 'suspended' };
  // 内容级同样先判 captcha：挑战页常把「无法验证此浏览器」一类文案和输入框放在同一页，
  // 先判 blocked 会把人类可过的挑战页误判成硬拦截。
  /* hintCaptcha=可见验证码控件（input#ca/audio）是 DOM 铁证——只许同级 DOM 证据
     （hintObj.otp=可见 2FA 输入框）推翻；纯文案 otp（'Enter the code' 在两类页都可能
     出现）压不住真控件。 */
  if (!hintObj?.otp && (has(NEEDLE.captchaPage) || hintCaptcha)) return { state: 'captcha' };
  /* Verify-it's-you 人机墙（用户规则 2026-12-03）：
     「Verify it's you / 验证是您本人」标题 + 无可见密码输入框 + 页面已渲染 = 跳人机。
     两个守卫缺一不可：
       · 密码框守卫——重验证密码页也是同标题（challenge/pwd 虽然在 URL 层已被放行，
         但 confirmidentifier 等重验证变体同样有框）——有框 = 正常流程，放行；
       · rendered 守卫——SPA Loading 相位什么元素都没有，无框是假象，防误判。
     hintObj/otp 在上方 badPassword 段前已定义。 */
  if (
    host === 'accounts.google.com'
    && /verify it['’]s you|验证是您本人|确认是您本人/i.test(low)
    && hintObj?.noPassword === true
    && hintObj?.rendered === true
    && !otp
  ) {
    return { state: 'captcha' };
  }
  /* Google multi-sign-in 会话上限页（84jtw17 实证 2026-12-14）：上限页文案里
     常带「验证身份/确认是您本人」字样，落在 NEEDLE.verify 之前必须先判——
     否则 AddSession 中后期撞上限会被误吞成 needs_verification → session_unconfirmed
     虚报「要求验证身份」，真因（池满）反而被埋掉。 */
  if (SESSION_LIMIT_RE.test(low)) return { state: 'session_limit' };
  if (has(NEEDLE.blocked)) return { state: 'blocked' };
  if (!otp && has(NEEDLE.captcha)) return { state: 'captcha' };
  if (!otp && has(NEEDLE.verify)) return { state: 'needs_verification' };
  return null;
}

/**
 * DOM 级验证码探测：pageText() 只有 body.innerText，input 的 id / aria-label 不在里面，
 * 所以人工挑战页必须再单独探一次选择器。命中返回「选择器原文 + aria-label 值」拼成的文本，
 * 交给 classify() 的 domHint 参与匹配；未命中返回空串。
 */

/** 暴力跳过泵（用户旨意）：见 Not now 就点，点到没有为止。
 *  实证双根因：①按钮不是 <button> 而是 div.VfPpkd-LgbsSe[jsaction] 自定义组件（span 文本），
 *  选择器必须用文本 Walker 找 jsaction 祖先；②playwright locator.click 的 actionability 检查
 *  在这类页面上卡死超时——必须用裸鼠标事件序列按坐标点（现场实证命中）。
 *  每轮点一个等 1.4s，直到没有为止。返回点击次数。 */
export async function pumpSkipButtons(page, { rounds = 8, allowCancel = false, log = () => {} } = {}) {
  const basePhrases = [
    'skip',
    'not now',
    'no thanks',
    'maybe later',
    'remind me later',
    'do this later',
    "i'll do this later",
    'ask me later',
    '跳过',
    '暂不',
    '以后再说',
    '不用了',
    '稍后',
    '稍后再说',
    '暂不设置',
    '以后设置'
  ];
  const PHRASES = allowCancel ? ['skip', 'cancel', 'not now', '跳过', '取消', ...basePhrases] : basePhrases;
  let clicks = 0;
  for (let i = 0; i < rounds; i++) {
    const box = await page.evaluate((phrases) => {
      const set = new Set(phrases.map((p) => p.toLowerCase()));
      const tryEl = (el, text) => {
        if (!el || el.offsetParent === null) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text };
      };
      // 先扫按钮/链接自身的完整文案与 aria-label（兼容内部嵌套多级 span 的 Material 按钮）
      for (const el of document.querySelectorAll('button, [role="button"], a[role="button"], [jsaction]')) {
        const label = ((el.innerText || el.textContent || '').trim() || (el.getAttribute('aria-label') || '').trim()).toLowerCase();
        if (!set.has(label)) continue;
        const hit = tryEl(el, label);
        if (hit) return hit;
      }
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const t = (w.currentNode.textContent || '').trim().toLowerCase();
        if (!set.has(t)) continue;
        const el = w.currentNode.parentElement.closest('[jsaction],button,[role="button"],a') || w.currentNode.parentElement;
        const hit = tryEl(el, t);
        if (hit) return hit;
      }
      return null;
    }, PHRASES).catch(() => null);
    if (!box) break;
    try {
      await page.mouse.move(box.x, box.y, { steps: 3 });
      await sleep(120);
      await page.mouse.down();
      await sleep(70);
      await page.mouse.up();
      clicks++;
      log(`暴力跳过命中: "${box.text}"`);
      await sleep(1400);
    } catch { break; }
  }
  return clicks;
}

async function captchaDomHints(page) {
  try {
    return await page.evaluate((sels) => {
      /* 可见性门禁（mohlkescharmann 实证）：Google v3 登录是单页应用，
         所有挑战类型（captcha 输入/音频元素/密码框）预渲染在同一个 DOM 里靠显隐切换——
         input#ca 与 <audio> 在正常密码页也物理存在，只是祖先 display:none。
         纯存在性探测 = 每个账号必判死。必须只数可见元素：
         有渲染框 + 祖先链无 display:none/visibility:hidden */
      const isVisible = (el) => {
        try {
          if (!el.getClientRects().length) return false;
          let node = el;
          while (node && node !== document.body) {
            const s = getComputedStyle(node);
            if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
            node = node.parentElement;
          }
          return true;
        } catch {
          return false;
        }
      };
      const probe = (sel) => {
        try {
          return [...document.querySelectorAll(sel)].find((el) => isVisible(el)) || null;
        } catch {
          return null;
        }
      };
      const found = [];
      for (const sel of sels.captcha) {
        const el = probe(sel);
        if (!el) continue;
        found.push(sel);
        const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
        if (aria) found.push(`aria-label="${aria}"`);
      }
      if (probe('audio')) found.push('audio challenge');
      /* 结构化扩展（Verify-it's-you 复合判据用）：
         noPassword = 无可见密码框（重验证密码页有框→放行；人机墙无框→判死）；
         rendered   = 有任何可见交互元素（SPA Loading 相位什么都没有→不判，防加载期误判）。
         reCAPTCHA 墙的 iframe 也是 rendered 证据之一。
         otp = 有可见 2FA/辅助输入（TOTP 码框/辅助邮箱框/2FA 方式选项）——
           2026-12-14 用户裁决：2FA 码页被「验证身份」文案反复误杀成人机墙，
           有框即还在正常流程，classify 对人机/验证类结局一律放行。 */
      const hasPassword = Boolean(probe('input[type="password"]'));
      const rendered = Boolean(
        probe('input')
        || probe('button')
        || probe('[role="button"]')
        || probe('iframe')
        || probe('a[href]')
      );
      const otp = Boolean((sels.otp || []).some((sel) => probe(sel)));
      return {
        text: found.join(' | '),
        captcha: found.length > 0,
        noPassword: !hasPassword,
        rendered,
        otp
      };
    }, { captcha: CAPTCHA_SELECTORS, otp: OTP_HINT_SELECTORS });
  } catch {
    return '';
  }
}

/**
 * 分类一次当前页面：正文 + DOM 探测。调用点统一走这里，
 * 不要再用只传两个参数的裸 classify —— 否则验证码页（input#ca + aria-label）只靠 innerText 是判不出来的。
 * @param {object} page
 * @param {string} [presetText] 已经取过的正文，避免重复 evaluate
 */
async function classifyPage(page, presetText) {
  const url = page.url();
  const text = presetText === undefined ? await pageText(page) : presetText;
  const host = parseUrl(url)?.hostname || '';
  const domHint = host === 'accounts.google.com' ? await captchaDomHints(page) : '';
  const r = classify(url, text, domHint);
  /* 硬守卫（误判实证）：页面上有密码输入框 = 正常登录流程，绝不是人机页。
     假阳性源：Google 登录页页脚 "protected by reCAPTCHA" 小字是 innerText 一部分，
     文字判据一命中就把密码页误判成 captcha → 死号。密码框在 = 铁证不是人机。 */
  if (r?.state === 'captcha') {
    const hasPwd = await page.locator('input[type="password"]:visible').count().catch(() => 0);
    if (hasPwd > 0) return null; // 密码页：分类器弃权，交回轮询的密码分支处理
  }
  return r;
}

/**
 * 当前 URL 的 host 是不是真的落在 myaccount.google.com。
 *
 * 为什么不直接 `/myaccount\.google\.com/.test(page.url())`（旧写法，假阳性根源一）：
 * 那是对**整串 URL** 做正则，Google 的中间态页会把目标地址塞进 query：
 *   https://accounts.google.com/restart?continue=https%3A%2F%2Fmyaccount.google.com%2F
 * URL 编码后的 myaccount.google.com 在字符串里仍然原样可见 → 正则命中 → 被判「已登录」。
 * 必须解析出 hostname 再比，和 classify() 里 host === 'myaccount.google.com' 的写法保持一致。
 */
export function isRealMyAccountUrl(rawUrl) {
  try {
    return /(^|\.)myaccount\.google\.com$/.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * 复核「是不是真的登录了」—— 只认 cookie 指纹，不认 URL 参数、不认页面文案。
 *
 * 关键：`probeLogin(page, context, { navigate: false })` 走的是 session.js 里的 provisional 分支，
 * 该分支**永不返回 email**（email 恒为空串），所以「probe.email === 账号邮箱」这个条件在
 * navigate:false 下永远不成立。这里的组合是：
 *   硬证据 = probeLogin(navigate:false).loggedIn ⇐ cookieFingerprint().ok ⇐ ≥2 个 Google 会话 cookie；
 *   软证据 = 当前页面上能读到的邮箱（readSignedInEmail，不触发导航），读到且不匹配就否决。
 * 没有 context 时一律不认定成功 —— 宁可不判成功，也不要再造一个「人工接管后登录成功」的假记录。
 */
async function confirmLoggedIn(page, context, account) {
  if (!context) return false;
  let probe = null;
  try {
    probe = await probeLogin(page, context, { navigate: false });
  } catch {
    return false;
  }
  if (!probe || !probe.loggedIn) return false;

  let email = '';
  try {
    email = await readSignedInEmail(page);
  } catch {
    email = '';
  }
  if (!email) email = String(probe.email || '').toLowerCase();
  const want = String(account.email || '').toLowerCase();
  if (email && want && !sameGoogleAccount(email, want)) {
    logger.warn(`[${account.email}] 页面看似已登录，但读到的是 ${email}，不判成功，继续等待`);
    return false;
  }
  return true;
}

/**
 * 按 page 缓存收尾结果：同一个 page 上多次调用只真正收尾一次。
 *
 * 为什么需要：人工接管成功时，`waitForHumanChallenge` 自己会收尾一次，
 * 外层 `human.ok` 分支还会再调一次 finalizeSuccess。两次 probeLogin 导航
 * 既慢又会在页面上抖动，用缓存把第二次压成直接返回同一个 Promise。
 */
const finalizeCache = new WeakMap();

/**
 * 登录成功收尾 —— **所有** ok=true 的出口都必须走这里。
 *
 * 这里是历史上最贵的 bug：login.js 有三条「人工接管后登录成功」的返回路径
 * （waitForHumanChallenge 内、密码步骤前 L631、验证页 L784），以前全是裸 return，
 * 直接跳过 saveStorageState。后果非常有特征：
 *   data/db.json 里 login ok=True "人工接管后登录成功"，紧接着 chain 报
 *   "Target page, context or browser has been closed"，而 data/states/ **永远是空的**
 *   —— 登录态只活在内存里，一个字节都没落盘。
 *
 * 两个容易踩的点：
 *   1) dismissPrompts / probeLogin 失败不许连累落盘。页面在收尾这一刻被用户关掉、
 *      或者导航超时都很常见，此时 cookie 其实已经在 context 里了，必须照存不误。
 *   2) 账号不一致要判死（防止 profile 里挂着别人的 cookie，还把状态存成本账号的）。
 */
export function finalizeSuccess(page, context, account, outcome, fopts = {}) {
  if (page && typeof page === 'object' && finalizeCache.has(page)) return finalizeCache.get(page);
  const p = doFinalizeSuccess(page, context, account, outcome, fopts);
  if (page && typeof page === 'object') finalizeCache.set(page, p);
  return p;
}

async function doFinalizeSuccess(page, context, account, outcome, fopts = {}) {
  /* 成功收尾前先泵跳过：selfie/passkey 等推销页出现在 myaccount 域（登录已判成功、轮询退出）之后，
     循环里的点击够不到——在这里统一补点，点到没有为止再复核落盘。 */
  if (page) await pumpSkipButtons(page, { rounds: 8, allowCancel: true, log: (m2) => logger.step(`[${account.email}] ${m2}`) }).catch(() => 0);
  const payload = { ...(outcome || {}) };

  let post = { loggedIn: false, email: '', cookies: 0 };
  if (fopts.container && fopts.rowContainerLogin) {
    // 优先走 ListAccounts 协议核对本号是否已在容器内且 Cookie 有效（~100ms、免受 gds.google.com 引导页干扰）；
    // 合成单测或协议未返回时回落 verifyContainerAccount 保持完整兼容。
    const proto = await listBrowserAccountsProto(context, { allowNewTab: false }).catch(() => null);
    const protoHit = proto?.ok ? proto.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email)) : null;
    if (protoHit) {
      payload.authuser = protoHit.authuser;
    } else {
      const proof = await verifyContainerAccount(context, account.email);
      if (!proof.ok) return proof;
      payload.authuser = proof.authuser;
    }
  } else {
    try {
      await dismissPrompts(page, 2);
    } catch (e) {
      logger.dim(`[${account.email}] 收尾 dismissPrompts 失败（继续落盘）: ${e.message}`);
    }

    try {
      post = (await probeLogin(page, context, { navigate: true })) || post;
    } catch (e) {
      logger.warn(`[${account.email}] 收尾校验 probeLogin 失败，仍按已登录落盘: ${e.message}`);
    }

    if (fopts.container) {
      // 容器（multi-sign-in）：authuser=0 通常是别人，账号一致性判据不适用——
      // 正确判据是账号出现在会话名单里（任意 authuser 位）。
      const jar = await readSignedInEmails(page).catch(() => []);
      const inJar = jar.some((e) => sameGoogleAccount(e.email, account.email));
      if (!inJar) {
        logger.warn(`[${account.email}] 收尾名单校验失败（jar: ${jar.map((e) => e.email).join(',') || '空'}），不落盘`);
        return { state: 'error', ok: false, resolved: false, detail: '登录后容器名单校验失败', email: '' };
      }
      payload.authuser = jar.find((e) => sameGoogleAccount(e.email, account.email))?.authuser;
    } else if (post.loggedIn && post.email && !sameGoogleAccount(post.email, account.email)) {
      logger.warn(`[${account.email}] 收尾发现账号不一致: ${post.email}，不落盘`);
      return { state: 'error', ok: false, resolved: false, detail: `登录后账号不一致: ${post.email}`, email: post.email };
    }
  }

  let ck = { count: 0, sessionLike: [], ok: false };
  try {
    ck = await cookieFingerprint(context);
  } catch {
    /* ignore */
  }

  // saveStorageState 内部自带 try/catch（失败返回 null），这里再包一层防它被改动后抛出来
  let saved = null;
  try {
    saved = await saveStorageState(account, context, { name: fopts.containerName });
  } catch (e) {
    logger.warn(`[${account.email}] saveStorageState 抛错: ${e.message}`);
  }
  if (saved) {
    logger.ok(`[${account.email}] 登录成功 (cookie ${ck.count})，storageState 已落盘: ${path.basename(saved.file)}`);
  } else {
    logger.warn(`[${account.email}] 登录态未能落盘（storageState 保存失败），进程关闭后这次登录会丢`);
  }

  return { ...payload, email: fopts.container ? account.email : post.email || account.email, cookies: ck.count };
}

/**
 * 人工挑战（captcha / needs_verification）的统一等待逻辑：窗口保留，最多 challengeWaitMs（默认 5 分钟），
 * 用户手动过验证码后程序自己继续轮询，一旦**确认**已登录就收尾并落盘。
 *
 * challengeWaitMs = 0 时立刻返回 { ok:false, waitedMs:0 }，行为与原「不等待」一致。
 *
 * 两个历史坑（都已修，别再退回去）：
 *   1) 判据曾用 `/myaccount\.google\.com/.test(page.url())`，被 restart?continue= 参数误命中 →
 *      假成功。现在走 isRealMyAccountUrl() 解析 hostname。
 *   2) 判成功就裸 return，跳过 saveStorageState。现在成功出口一律走 finalizeSuccess()。
 *
 * @param {object} context 必须传：没有 context 就无法用 cookie 指纹复核，一律不判成功
 * @returns {Promise<{ok:boolean, state:string, waitedMs:number, resolved:boolean, detail:string}>}
 *          resolved=true 表示挑战页已经离开（页面推进到密码/验证/被拒页），调用方应继续流程。
 */
async function waitForHumanChallenge(page, account, cfg, label = '人工验证', context = null) {
  const waitMs = Number(cfg?.challengeWaitMs || 0);
  if (!(waitMs > 0)) {
    return { ok: false, state: '', waitedMs: 0, resolved: false, detail: `${label}: challengeWaitMs=0，不等待` };
  }
  if (!context) {
    logger.warn(`[${account.email}] ${label}: 未传 context，无法用 cookie 指纹复核登录态，本次不做成功判定`);
  }
  logger.warn(`[${account.email}] ${label}：窗口已保留，最多等待 ${Math.round(waitMs / 1000)}s 供人工过验证码`);
  const deadline = Date.now() + waitMs;
  let last = '';
  let offChallenge = 0;
  while (Date.now() < deadline) {
    await sleep(1500);
    // 若页面已进入 2FA 方式选择页或出现 TOTP 输入框，而本号持有 2FA 密钥，立即唤醒交回主循环自动完成！
    if (account?.totp && ((await selectionVisible(page)) || (await waitAny(page, SEL.totpInput, { timeout: 150 })))) {
      logger.info(`[${account.email}] ${label}：检测到 2FA 选择/验证码页，切回自动 2FA 流程`);
      return {
        ok: false,
        state: 'totp_ready',
        waitedMs: waitMs - (deadline - Date.now()),
        resolved: true,
        detail: `${label}: 已进入 2FA 页面，交回自动验证`
      };
    }
    const text = await pageText(page).catch(() => '');
    const s = await classifyPage(page, text);
    last = s?.state || 'unknown';

    // 登录成功的**必要条件**：DOM/文案判定 logged_in，或当前 host 真的是 myaccount。
    // 光有 URL 还不够 —— 必须再过一道 cookie 指纹复核（confirmLoggedIn）。
    const urlLooksLoggedIn = last === 'logged_in' || isRealMyAccountUrl(page.url());
    if (urlLooksLoggedIn && (await confirmLoggedIn(page, context, account))) {
      logger.ok(`[${account.email}] ${label}：人工接管后已登录（cookie 指纹复核通过）`);
      const payload = {
        ok: true,
        state: 'logged_in',
        waitedMs: waitMs - (deadline - Date.now()),
        resolved: true,
        detail: '人工接管后登录成功'
      };
      // 成功出口必须收尾落盘，不许裸 return
      return context ? await finalizeSuccess(page, context, account, payload) : payload;
    }

    // 挑战页消失（推进到密码步骤 / TOTP / 被拒页）：连续两次非挑战态才认，避免过渡页抖动误判
    if (last !== 'captcha' && last !== 'needs_verification' && last !== 'otp_required' && last !== 'recovery_email') offChallenge++;
    else offChallenge = 0;
    if (offChallenge >= 2) {
      return { ok: false, state: last, waitedMs: waitMs - (deadline - Date.now()), resolved: true, detail: `${label}: 挑战页已离开（${last}），流程继续` };
    }
  }
  return { ok: false, state: last, waitedMs: waitMs, resolved: false, detail: `${label}: ${Math.round(waitMs / 1000)}s 内未完成` };
}


/** 页面是不是二维码 / 扫码挑战（URL 命中，或页面里有 g.co/verify 链接与 begin 直链） */
async function looksLikeQrChallenge(page) {
  if (isQrChallengeUrl(page.url())) return true;
  try {
    return await page.evaluate(() => {
      const t = document.body?.innerText || '';
      if (/g\.co\/verify\/[A-Za-z0-9_-]+/.test(t)) return true;
      return /devicephoneverification\/begin\?/.test(document.documentElement.innerHTML || '');
    });
  } catch {
    return false;
  }
}

// On a shared profile, never submit another account's password or put an
// authenticator code in a generic SMS/phone field. Missing identity = stop.
function isAccountChooser(raw) {
  try { const u = new URL(raw); return u.origin === 'https://accounts.google.com' && /\/accountchooser\/?$/i.test(u.pathname); }
  catch { return false; }
}
export async function matchesContainerCredentialPage(page, email, step) {
  return page.evaluate(({ email, step }) => {
    if (location.origin !== 'https://accounts.google.com' || !['pwd', 'totp', 'kpe'].includes(step) || !location.pathname.endsWith('/challenge/' + step)) return false;
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    if (step === 'totp' && ![...document.querySelectorAll('input[name="totpPin"],input#totpPin')].some(visible)) return false;
    if (step === 'kpe' && ![...document.querySelectorAll('input#knowledge-preregistered-email-response,input[name="knowledgePreregisteredEmailResponse"],input[type="email"]')].some(visible)) return false;
    const canon = (raw) => {
      const s = String(raw || '').trim().toLowerCase();
      const at = s.indexOf('@');
      if (at <= 0) return s;
      const local = s.slice(0, at);
      const dom = s.slice(at + 1);
      if (dom === 'gmail.com' || dom === 'googlemail.com') {
        const base = local.split('+')[0].replace(/\./g, '');
        return `${base}@gmail.com`;
      }
      return s;
    };
    const want = canon(email);
    const ids = new Set([...document.querySelectorAll('#profileIdentifier,[data-profile-identifier]')].filter(visible)
      .map(el => canon(el.getAttribute('data-profile-identifier') || el.textContent || '')).filter(Boolean));
    return ids.size === 1 && ids.has(want);
  }, { email: String(email).trim().toLowerCase(), step }).catch(() => false);
}

/** 二维码降级留下的移动端环境句柄，按 page 暂存，登录流程结束统一释放 */
const qrFinalizers = new WeakMap();

/** 二维码挑战 → 短信验证，失败不抛，返回结构化结果 */
async function tryDowngradeQr(page, context, account) {
  const cfg = config.login?.qrDowngrade || {};
  if (cfg.enabled === false) {
    return { ok: false, downgraded: false, detail: '配置里关闭了 qrDowngrade' };
  }
  try {
    const r = await downgradeQr(page, context, account, {
      ua: cfg.ua || undefined,
      transport: cfg.transport,
      smsOpenUa: cfg.smsOpenUa,
      holdEnvUntil: cfg.holdEnvUntil
    });
    if (r?.finalize) qrFinalizers.set(page, r.finalize);
    return r;
  } catch (e) {
    return { ok: false, downgraded: false, detail: e.message };
  }
}

/* ------------------------------------------------------------------ *
 * 只监听、不导航的人工登录观察器（runner 的 watchlogin 动作专用）
 * ------------------------------------------------------------------ */

/**
 * 判定异常是不是「页面/上下文/浏览器已经没了」。
 * 三种驱动的文案不一致（Playwright: Target page, context or browser has been closed /
 * CDP 兼容层: Session closed / socket hang up），这里统一用正则兜住，
 * 命中即视为 page_closed —— 监听期间用户关窗是完全正常的事件，不该当成 error 抛给上层。
 */
function looksClosedError(e) {
  const msg = String((e && e.message) || e || '');
  return /Target page, context or browser has been closed|Target closed|has been closed|browser has been closed|session closed|connection closed|socket hang up|WebSocket is already in CLOSING or CLOSED state/i.test(
    msg
  );
}

/**
 * 监听「人工登录」是否完成 —— **只读，绝不碰页面**。
 *
 * 为什么必须有这个函数（2026-12 真实事故）：
 *   用户手动在 Edge 窗口里过验证码，与此同时另一条命令触发了 login 动作。
 *   loginGoogle() 第一步就是 probeLogin(navigate:true) + 打开登录页，
 *   直接把用户正在过验证码的页面冲掉，会话报废（日志里「打开登录页」紧跟在
 *   「检查当前登录态」之后，浏览器随后 exit code=-1）。
 *   当时的真正问题不是「login 太粗暴」，而是那个窗口**根本没有任务在监听登录结果**，
 *   唯一能观测登录态的动作只有 login 本身 —— 于是只能靠「再登录一次」去探活。
 *
 * 这个函数就是补上缺的那只眼睛，所以它的约束是硬的：
 *   1) 不导航：probeLogin 一律 `navigate: false`（session.js 的 provisional 分支，
 *      只数 cookie，不发任何请求）；
 *   2) 不填表单、不点按钮、不注入 JS 改 DOM；
 *   3) 轮询期间只读 page.url() 与 readSignedInEmail()（后者只读 body.innerText）；
 *   4) 窗口被关 / 浏览器退出 → 立刻返回 page_closed，不重试、不重开；
 *   5) 不写 storageState —— 落盘交给 runner（doWatchLogin），观察器保持纯读。
 *
 * 登录态判据与 login.js 内部的 confirmLoggedIn 一致：cookie 指纹（≥2 个 Google 会话 cookie）
 * 为硬证据；能从页面上读邮箱时，邮箱必须等于本账号，读到别人的邮箱就继续等。
 *
 * @param {object} page      Playwright/CDP page
 * @param {object} context   BrowserContext（cookie 指纹来源；缺了就无法判定，只能等超时）
 * @param {{email?:string, id?:string}} account
 * @param {{pollMs?:number, timeoutMs?:number, onTick?:(t:{waitedMs:number,url:string,loggedIn:boolean})=>void}} [opts]
 * @returns {Promise<{ok:boolean, loggedIn?:boolean, email?:string, waitedMs:number, reason?:string}>}
 */
export async function watchForLogin(page, context, account, { pollMs = 3000, timeoutMs = 600000, onTick } = {}) {
  const startedAt = Date.now();
  const stepMs = Math.max(300, Number(pollMs) || 3000);
  const limitMs = Math.max(1000, Number(timeoutMs) || 600000);
  const want = String((account && account.email) || '').toLowerCase();
  const waitedMs = () => Date.now() - startedAt;

  const pageGone = () => {
    if (!page) return true;
    try {
      return Boolean(page.isClosed());
    } catch {
      return true;
    }
  };
  const readUrl = () => {
    try {
      return String(page.url() || '');
    } catch {
      return '';
    }
  };

  let warnedMismatch = false;

  for (;;) {
    if (pageGone()) return { ok: false, reason: 'page_closed', waitedMs: waitedMs() };
    if (waitedMs() >= limitMs) return { ok: false, reason: 'timeout', waitedMs: waitedMs() };

    let probe = null;
    try {
      // navigate:false = session.js 的 provisional 分支：只读 cookie 指纹，页面一动不动
      probe = await probeLogin(page, context, { navigate: false });
    } catch (e) {
      if (looksClosedError(e) || pageGone()) return { ok: false, reason: 'page_closed', waitedMs: waitedMs() };
      logger.dim(`      [watch] 探测失败（继续等）: ${String(e.message || e).slice(0, 120)}`);
      probe = { loggedIn: false, email: '' };
    }

    const loggedIn = Boolean(probe && probe.loggedIn);

    // provisional 分支的 email 恒为空串，只能从当前页面只读解析（不导航、只读 innerText）
    let email = '';
    if (loggedIn) {
      try {
        email = String((await readSignedInEmail(page)) || '').toLowerCase();
      } catch (e) {
        if (looksClosedError(e) || pageGone()) return { ok: false, reason: 'page_closed', waitedMs: waitedMs() };
        email = '';
      }
      if (pageGone()) return { ok: false, reason: 'page_closed', waitedMs: waitedMs() };
    }

    if (typeof onTick === 'function') {
      try {
        onTick({ waitedMs: waitedMs(), url: readUrl(), loggedIn });
      } catch {
        /* 回调里的日志异常不许打断监听 */
      }
    }

    if (loggedIn) {
      if (!email || !want || sameGoogleAccount(email, want)) {
        logger.ok(`[${account?.email || want || '?'}] 监听命中：已登录（cookie 指纹通过${email ? `，页面邮箱 ${email}` : '，未读到页面邮箱'}）`);
        return { ok: true, loggedIn: true, email: email || want, waitedMs: waitedMs() };
      }
      if (!warnedMismatch) {
        warnedMismatch = true;
        logger.warn(`      [watch] 页面看起来已登录，但读到的是 ${email}，与 ${want} 不符，继续等待`);
      }
    }

    await sleep(stepMs);
  }
}

/* -------- TOTP 自动填写：诊断日志 + 一次候选变体重试 + 失败落盘 -------- */

/** 页面明确说「验证码不对」的文案（注意不要放「试试其他方式」这类常驻链接） */
const TOTP_BAD_NEEDLES = [
  '验证码错误',
  '验证码无效',
  '无效的验证码',
  '验证码不正确',
  '您输入的验证码有误',
  'Incorrect code',
  'Invalid code',
  'Wrong code',
  "That code didn't work",
  "That code isn't valid",
  "The code you entered is incorrect",
  'This code is invalid'
];

/** 重试时的变体优先级：先试最常见的不一致（宽松位流），再试补位/前置补字符 */
const TOTP_VARIANT_ORDER = ['lenient', 'prepend0', 'pad4', 'pad6', 'pad3', 'pad1', 'std'];

/** 解析 candidates() 的 "123456 (keylen=20)" */
function parseCandidateValue(v) {
  const m = /^(\d{6,8})\s*\(keylen=(\d+)\)$/.exec(String(v || '').trim());
  return m ? { code: m[1], keylen: Number(m[2]) } : null;
}

/** 挑一个还没试过、且码与刚被拒的不相同的变体 */
function pickTotpVariant(secret, { tried = [], currentCode = '' } = {}) {
  let cands = {};
  try {
    cands = candidates(secret);
  } catch (e) {
    logger.dim(`  candidates 计算失败: ${e.message}`);
    return null;
  }
  for (const name of TOTP_VARIANT_ORDER) {
    if (tried.includes(name)) continue;
    const p = parseCandidateValue(cands[name]);
    if (!p) continue;
    if (p.code === currentCode) continue; // 和刚被拒的码一样，换过去也没意义
    return { name, ...p };
  }
  return null;
}

async function hasTotpField(page) {
  for (const sel of SEL.totpInput) {
    try {
      if (await page.locator(sel).first().isVisible()) return true;
    } catch {
      /* 换下一个候选 */
    }
  }
  return false;
}

/** 提交后判定：rejected=页面报错 / accepted=离开验证码页 / unknown=看不出 */
async function totpVerdict(page, { timeoutMs = 9000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 与 waitForHumanChallenge 同一个坑：不能对整串 URL 做正则。
    // accounts.google.com/restart?continue=https%3A%2F%2Fmyaccount.google.com%2F 会被
    // 误判成「已到 myaccount」→ 把一个被拒的 TOTP 也报成 accepted。
    if (isRealMyAccountUrl(page.url())) return 'accepted';
    const text = (await pageText(page)).toLowerCase();
    if (TOTP_BAD_NEEDLES.some((n) => text.includes(n.toLowerCase()))) return 'rejected';
    if (!(await hasTotpField(page))) return 'accepted';
    await sleep(700);
  }
  return 'unknown';
}

/** 全失败时落盘排查记录（绝不含 secret 明文） */
function writeTotpArtifact(account, payload) {
  try {
    const key = String(account?.email || account?.id || 'unknown').replace(/[^\w.@-]/g, '_');
    const dir = ensureDir(abs(path.join(config.artifactsDir, key)));
    const file = path.join(dir, `totp-${stamp()}.json`);
    writeJsonAtomic(file, payload);
    return file;
  } catch (e) {
    logger.dim(`  写 TOTP 排查记录失败: ${e.message}`);
    return null;
  }
}

async function autoTotp(page, account, boundIdentity = false) {
  const raw = account?.totp;
  if (!raw || !String(raw).trim()) return { ok: false, reason: '账号没有配置 TOTP 密钥' };

  let secret;
  let info;
  try {
    secret = secretFromUri(raw);
    info = describe(secret); // std/lenient 选路 + key 指纹 + 当前码
  } catch (e) {
    return { ok: false, reason: `TOTP 密钥无法解析: ${e.message}` };
  }

  const rem = totpRemaining();
  if (rem < 6) {
    logger.dim(`  TOTP 窗口剩余 ${rem}s，等待下一个窗口`);
    await sleep((rem + 1) * 1000);
    info = describe(secret); // 换窗口后重算码与剩余秒
  }

  let code = info.code;
  logger.dim(`  TOTP mode=${info.mode} keylen=${info.keylen} 剩余 ${info.remain}s 码=${code.slice(0, 2)}****`);

  // The timer above can cross a navigation. Recheck before filling and before
  // submitting; a bound row must never fall back to SMS/generic tel selectors.
  const inputs = boundIdentity ? ['input[name="totpPin"]', 'input#totpPin'] : SEL.totpInput;
  if (boundIdentity && !(await matchesContainerCredentialPage(page, account.email, 'totp'))) return unconfirmedSession('verification');
  const field = await fillFirst(page, inputs, code, { timeout: 12000, label: 'TOTP' });
  if (!field) return { ok: false, reason: '找不到验证码输入框' };
  if (boundIdentity && !(await matchesContainerCredentialPage(page, account.email, 'totp'))) return unconfirmedSession('verification');
  const clicked = await clickFirst(page, stepNextCandidates(SEL.totpNext, page.url()), { timeout: 8000, label: '提交验证码' });
  logger.step(`  已提交 TOTP ${code.slice(0, 2)}****（mode=${info.mode} 剩余 ${info.remain}s）`);
  if (!clicked) return { ok: false, reason: '找不到验证码提交按钮', code, mode: info.mode };

  const tried = [info.mode];
  let verdict = await totpVerdict(page);
  if (boundIdentity && verdict === 'rejected') return { ok: false, reason: '身份验证器拒绝验证码，请由持有人核对' };

  // 页面明确报「验证码错误」：换一个解码变体重试，最多 1 次
  if (verdict === 'rejected') {
    const alt = pickTotpVariant(secret, { tried, currentCode: code });
    if (alt) {
      tried.push(alt.name);
      logger.warn(`  TOTP 被页面拒绝，重试变体=${alt.name}（keylen=${alt.keylen} 码=${alt.code.slice(0, 2)}****）`);
      const field2 = await fillFirst(page, SEL.totpInput, alt.code, { timeout: 8000, label: 'TOTP 重试' });
      if (field2) {
        await clickFirst(page, stepNextCandidates(SEL.totpNext, page.url()), { timeout: 8000, label: '提交验证码(重试)' });
        code = alt.code;
        verdict = await totpVerdict(page);
        if (verdict !== 'rejected') {
          logger.ok(`  重试变体 ${alt.name} 已提交，页面未再报错`);
          return { ok: true, code, mode: alt.name, tried, verdict };
        }
        logger.warn(`  重试变体 ${alt.name} 仍被拒绝`);
      } else {
        logger.warn('  重试时已找不到验证码输入框');
      }
    } else {
      logger.warn('  没有可换的解码变体（candidates 里没有别的码）');
    }
  }

  if (verdict === 'rejected') {
    const file = writeTotpArtifact(account, {
      at: new Date().toISOString(),
      mode: info.mode,
      keyHex: info.keyHex,
      keylen: info.keylen,
      chars: info.chars,
      bits: info.bits,
      droppedBits: info.droppedBits,
      remain: totpRemaining(), // 落盘时刻的剩余秒
      firstRemain: info.remain, // 首次取码时的剩余秒
      tried: [...tried],
      codePrefix: code.slice(0, 2),
      verdict,
      urlPath: (() => {
        try {
          return new URL(page.url()).pathname;
        } catch {
          return '';
        }
      })()
    });
    if (file) logger.warn(`  TOTP 排查记录: ${path.relative(process.cwd(), file)}`);
    return { ok: false, reason: 'TOTP 验证码被页面拒绝', code, mode: info.mode, tried, verdict };
  }

  return { ok: true, code, mode: info.mode, tried, verdict };
}

/** 校验并规范化账号的辅助邮箱字段（空或非邮箱格式返回空串） */
export function normalizeRecoveryEmail(raw) {
  const s = String(raw || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : '';
}

const RECOVERY_REJECT_RE = /wrong email|doesn['’]t match|did not match|couldn['’]t verify|try again|enter a valid email|邮箱地址不正确|电子邮件地址不正确|不匹配|请重试|请输入有效的电子邮件|无法验证/i;

/**
 * 在辅助邮箱确认页（/challenge/kpe）自动填写 account.recovery 并提交。
 * 返回 { ok:true } 或 { ok:false, reason } / { state:'session_unconfirmed', ... }。
 */
export async function autoRecoveryEmail(page, account, boundIdentity = false) {
  const recovery = normalizeRecoveryEmail(account?.recovery);
  if (!recovery) return { ok: false, reason: '账号未配置有效的辅助邮箱（recovery）' };

  if (boundIdentity && !(await matchesContainerCredentialPage(page, account.email, 'kpe'))) {
    return unconfirmedSession('verification');
  }
  const field = await fillFirst(page, SEL.recoveryEmailInput, recovery, { timeout: 12000, label: '辅助邮箱' });
  if (!field) return { ok: false, reason: '找不到辅助邮箱输入框' };
  if (boundIdentity && !(await matchesContainerCredentialPage(page, account.email, 'kpe'))) {
    return unconfirmedSession('verification');
  }

  const clicked = await clickFirst(page, stepNextCandidates(SEL.recoveryEmailNext, page.url()), {
    timeout: 8000,
    label: '提交辅助邮箱'
  });
  if (!clicked) {
    // 兜底：若不同语言/DOM 变体未命中按钮，对已填输入框按回车提交
    const pressed = await page.locator(field).first().press('Enter').then(() => true).catch(() => false);
    if (!pressed) return { ok: false, reason: '找不到辅助邮箱提交按钮' };
  }
  logger.step(`  已提交辅助邮箱（${recovery.replace(/(^[^@]{2})[^@]*(@)/, '$1***$2')}）`);

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await sleep(450);
    const curUrl = page.url() || '';
    if (!/\/challenge\/kpe(?:\/|$|\?)/.test(curUrl)) {
      return { ok: true, verdict: 'advanced' };
    }
    const txt = await pageText(page).catch(() => '');
    if (RECOVERY_REJECT_RE.test(txt)) {
      return { ok: false, rejected: true, reason: '辅助邮箱被页面拒绝（不匹配或填写有误）' };
    }
  }
  return { ok: true, verdict: 'pending' };
}

/**
 * Google 账号登录。
 * @returns {Promise<{state:string, ok:boolean, detail:string, email?:string}>}
 */
/**
 * Google 账号登录入口：包一层，保证二维码降级留下的移动端环境一定被释放。
 */
export async function loginGoogle(account, page, context, opts = {}) {
  try {
    return await loginGoogleInner(account, page, context, opts);
  } finally {
    const fn = qrFinalizers.get(page);
    if (fn) {
      qrFinalizers.delete(page);
      await fn().catch(() => {});
    }
  }
}

async function loginGoogleInner(account, page, context, opts = {}) {
  // 容器内同页连登多号：finalizeCache 是 WeakMap 且不随登录轮次失效，
  // 每个新登录必须清掉上一次的缓存结果（登录内部多次 finalize 的复用不受影响）。
  finalizeCache.delete(page);
  // cfg 允许调用方覆盖 challengeWaitMs：人机检测（precheck）传 0——
  // 撞人机挑战本身就是终局判定（死号），不陪跑人工过码窗口。
  const cfg = { ...(config.login || {}), ...(opts.challengeWaitMs !== undefined ? { challengeWaitMs: opts.challengeWaitMs } : {}) };
  const stepTimeout = opts.stepTimeoutMs || cfg.stepTimeoutMs || 45000;
  // addSession = 容器加号模式：不清已有会话/不登出别人；
  // 成功判据从「authuser=0 是本号」换成「本号在会话名单里」。
  const addSession = Boolean(opts.addSession);
  const rowContainerLogin = addSession && opts.rowContainerLogin === true;
  const fopts = { container: addSession, containerName: opts.containerName, rowContainerLogin };

  if (!account.password) return { state: 'error', ok: false, detail: '账号缺少密码' };

  if (config.headless) {
    logger.warn(`[${account.email}] 当前是 headless 模式，Google 对无头浏览器更敏感；登录类任务建议 headless=false 或 browserMode=sidecar`);
  }

  logger.step(`[${account.email}] 检查当前登录态`);
  // probeLogin 只在 host=myaccount.google.com 时才判 logged_in；未登录访问 myaccount
  // 实测 302 到 www.google.com/account/about（营销页），那条判据不会命中——这是对的
  // （session.js 的 probeLogin 在该分支落到 readSignedInEmail() 空值 → loggedIn:false，
  //   是明确的「未登录」，不是 unknown）。营销页的 NEEDLE 误判统一由 classify() 兜住。
  if (addSession && !rowContainerLogin) {
    // 容器：判据 = 会话名单成员（authuser=0 多半是别的号，不能当判据；
    // 更不能登出别人——旧路径的「登错号就 logout+clearCookies」在容器里是团灭操作）
    const jar = await readSignedInEmails(page).catch(() => []);
    if (jar.some((e) => sameGoogleAccount(e.email, account.email))) {
      logger.ok(`[${account.email}] 已在容器会话名单（authuser=${jar.find((e) => sameGoogleAccount(e.email, account.email))?.authuser}），跳过登录`);
      return finalizeSuccess(page, context, account, { state: 'logged_in', ok: true, detail: '容器内已登录（跳过）' }, fopts);
    }
    if (jar.length) logger.dim(`[${account.email}] 容器现有 ${jar.length} 个会话，本号不在列，走 AddSession 加号`);
  } else if (!addSession) {
    const pre = await probeLogin(page, context, { navigate: true });
    if (pre.loggedIn && pre.email && sameGoogleAccount(pre.email, account.email)) {
      logger.ok(`[${account.email}] 已处于登录态，跳过登录`);
      // 「已经登录、跳过」也是成功出口：以前这里裸 return，profile 明明登录着却从不写
      // storageState —— 正好解释了「db 里有成功记录、data/states/ 却是空的」。
      return finalizeSuccess(page, context, account, { state: 'logged_in', ok: true, detail: '已登录（跳过）' });
    }
    if (pre.loggedIn && pre.email && !sameGoogleAccount(pre.email, account.email)) {
      logger.warn(`[${account.email}] 当前实例登录的是 ${pre.email}，先退出`);
      await logoutGoogle(page);
      await context.clearCookies().catch(() => {});
    } else if (pre.loggedIn) {
    // cookie 看起来有效但读不到邮箱，做一次强校验
    logger.dim('  会话疑似有效但读不到邮箱，执行强校验');
    const again = await probeLogin(page, context, { navigate: true });
    if (again.loggedIn && sameGoogleAccount(again.email, account.email)) {
      // 同上：强校验通过也是成功出口，必须落盘
      return finalizeSuccess(page, context, account, { state: 'logged_in', ok: true, detail: '已登录（强校验通过）' });
    }
    if (again.loggedIn) {
      await logoutGoogle(page);
      await context.clearCookies().catch(() => {});
    }
    }
  }

  logger.step(`[${account.email}] 打开登录页`);
  // addSession：Google 官方 multi-sign-in 加号入口，完成后回到 continue= 页（新号占新 authuser 位）
  const signInUrl = addSession
    ? `https://accounts.google.com/AddSession?service=accountsettings&continue=${encodeURIComponent('https://myaccount.google.com/')}`
    : cfg.signInUrl;
  await goto(page, signInUrl, { timeout: stepTimeout, tries: 2 });
  // 2026-12 实测：config 里的 /signin/v2/identifier?...flowName=GlifWebSignIn 会被服务端
  // 302 改写成 /v3/signin/identifier?...flowName=WebLiteSignIn。这里按路径判「在登录页」，
  // 不写死 v2，落点不是 identifier 页才告警（可能是挑战页或被拒页）。
  if (isLoginPageUrl(page.url())) {
    logger.dim(`  已进入登录页: ${new URL(page.url()).pathname}`);
  } else {
    logger.warn(`  未落到 identifier 页，当前: ${String(page.url()).slice(0, 120)}`);
  }
  /* 上限页必须先于 rowContainerLogin 落点门禁判——它的 URL 不是 identifier/chooser，
     会被门禁当成「被拒页」误报成 verification 而漏掉真因（容器会话已满）。 */
  if (addSession && (await isSessionLimitPage(page))) {
    return { state: 'session_limit', ok: false, detail: '容器已达 Google 最大登录账号数（会话上限）' };
  }
  /* confirmidentifier 重验证页（2026-12-13 用户实证）：上一会话掉登录后 AddSession
     落在旧号的「验证身份」页——URL 不是 identifier，放下去会被落点门禁打成 verification。
     逃生路径：点「下一步」→ 下一屏点邮箱 pill（#profileIdentifier，带下拉箭头）
     → 回标准 identifier 输入页，之后走正常流程。 */
  if (/confirmidentifier/i.test(page.url())) {
    logger.step(`[${account.email}] 命中 confirmidentifier 重验证页（上一会话掉登录），走「下一步→邮箱」回 identifier`);
    await clickFirst(page, ['#identifierNext', 'button:has-text("下一步")', 'button:has-text("Next")'], { timeout: 8000, label: '重验证页 下一步' });
    await sleep(1600);
    const pill = await clickFirst(
      page,
      ['#profileIdentifier', '[data-profile-identifier]', 'button:has-text("@")', '[role="button"]:has-text("@")'],
      { timeout: 8000, label: '邮箱pill（回邮箱输入页）' }
    );
    await sleep(1600);
    if (!pill) logger.dim('  未找到邮箱pill——继续按常规流程尝试（可能仍停在挑战页）');
  }
  if (rowContainerLogin && (parseUrl(page.url())?.origin !== 'https://accounts.google.com' ||
      (!isLoginPageUrl(page.url()) && !isAccountChooser(page.url())))) return unconfirmedSession('verification');
  await dismissPrompts(page, 1);

  // AddSession 落地常是账号选择器（列出已有会话 + 「使用其他账号」）——先点它才见邮箱框
  if (addSession && !(await waitAny(page, SEL.emailInput, { timeout: 3500 }))) {
    await clickFirst(
      page,
      [
        'li:has-text("Use another account")',
        'div[role="link"]:has-text("Use another account")',
        'li:has-text("使用其他账号")',
        'div[role="link"]:has-text("使用其他账号")'
      ],
      { timeout: 7000, label: '使用其他账号' }
    );
    await sleep(1000);
    /* 「使用其他账号」入口翻页后才亮上限页的情形（选择器内嵌上限提示） */
    if (await isSessionLimitPage(page)) {
      return { state: 'session_limit', ok: false, detail: '容器已达 Google 最大登录账号数（会话上限）' };
    }
  }

  // 1) 邮箱步骤
  const hasEmail = await waitAny(page, SEL.emailInput, { timeout: 15000 });
  if (hasEmail) {
    const filled = await fillFirst(page, SEL.emailInput, account.email, { timeout: 12000, label: '邮箱' });
    if (!filled) {
      await shot(page, account, 'login-no-email-input');
      await dumpDom(page, account, 'login-no-email-input');
      return { state: 'error', ok: false, detail: '找不到邮箱输入框' };
    }
    await clickFirst(page, SEL.emailNext, { timeout: 10000, label: '下一步(邮箱)' });
  } else {
    // 可能是账号选择页
    const tile = page.locator(`div[data-identifier="${account.email}"], li[data-identifier="${account.email}"]`).first();
    if (await tile.count().catch(() => 0)) {
      await tile.click().catch(() => {});
      logger.dim('  从账号选择列表进入');
    } else {
      logger.dim('  未见邮箱输入框，直接等密码框/挑战页');
    }
  }

  // 2) 密码步骤：Google 常先播过渡页，也可能直接甩拦截页；边等边判状态
  logger.dim('  等待密码输入框 / 拦截状态');
  let pwField = null;
  let qrTried = false;
  let pwSelTried = false;
  let pwDeadline = Date.now() + Math.max(15000, Math.round(stepTimeout * 0.6));
  while (Date.now() < pwDeadline) {
    pwField = await waitAny(page, SEL.passwordInput, { timeout: 600 });
    if (pwField) break;

    // 2FA 方式选择页也可能出现在密码步之前（重验证流）——先点身份验证器再等
    if ((await selectionVisible(page)) && !pwSelTried) {
      pwSelTried = true;
      logger.step(`[${account.email}] 2FA 方式选择页 → 自动选 Google 身份验证器`);
      await clickFirst(page, SEL.authenticatorPick, { timeout: 8000, label: '身份验证器选项' });
      pwDeadline = Date.now() + Math.max(15000, Math.round(stepTimeout * 0.6));
      continue;
    }

    const text = await pageText(page);
    const cls = await classifyPage(page, text);
    if (process.env.SC_DEBUG_LOGIN) {
      logger.dim(`  [dbg] url=${page.url().slice(0, 110)} len=${text.length} cls=${cls ? cls.state : 'null'}`);
    }
    if (rowContainerLogin && ['captcha','qr_challenge','needs_verification'].includes(cls?.state)) return { ok: false, state: cls.state, detail: `命中人机/验证挑战（${cls.state}），已停止自动化` };
    if (cls && cls.state === 'qr_challenge' && !qrTried) {
      qrTried = true;
      logger.step(`[${account.email}] 密码步骤前出现二维码挑战，尝试降级成短信验证`);
      const qr = await tryDowngradeQr(page, context, account);
      if (qr.ok) {
        logger.ok(`  降级成功 [${qr.stage}] rid=${qr.rid} 短信页=${qr.smsOpenedWith || '?'}（${qr.detail}）`);
        await sleep(1000);
        continue;
      }
      logger.warn(`  二维码降级未成功: ${qr.detail}`);
      await shot(page, account, 'login-qr-downgrade-failed');
      return { state: 'needs_verification', ok: false, detail: `二维码降级失败: ${qr.detail}` };
    }

    if (cls && cls.state !== 'logged_in') {
      // captcha / needs_verification 是「人在场就能过」的挑战态：窗口先保留，等用户手动过，
      // 过了自动继续；只有等待超时（或 challengeWaitMs=0）才按失败收口。
      if (cls.state === 'captcha' || cls.state === 'needs_verification') {
        logger.warn(`[${account.email}] 需要人工过验证码（窗口已保留）: ${cls.state} (${page.url()})`);
        await shot(page, account, `login-${cls.state}`);
        await dumpDom(page, account, `login-${cls.state}`);
        const human = await waitForHumanChallenge(page, account, cfg, '需要人工过验证码（窗口已保留）', context);
        // 成功出口必须走收尾（dismissPrompts + probeLogin 校验 + saveStorageState），不许裸 return：
        // 裸 return 就是 data/states/ 一直空着的直接原因。finalizeSuccess 按 page 缓存，重复调不会重复落盘。
        if (human.ok) {
          return finalizeSuccess(page, context, account, {
            state: 'logged_in',
            ok: true,
            waitedMs: human.waitedMs,
            resolved: true,
            detail: '人工接管后登录成功'
          }, fopts);
        }
        if (human.resolved) {
          // 挑战页已经离开（例如推进到密码步骤），重置等待窗口后继续走主流程
          pwDeadline = Date.now() + Math.max(15000, Math.round(stepTimeout * 0.6));
          logger.dim(`  挑战页已离开（${human.state}），继续登录流程`);
          continue;
        }
        return { state: cls.state, ok: false, detail: `登录前状态: ${cls.state}（${human.detail}）` };
      }

      logger.warn(`[${account.email}] 密码步骤前被拦下: ${cls.state} (${page.url()})`);
      await shot(page, account, `login-${cls.state}`);
      await dumpDom(page, account, `login-${cls.state}`);
      if (cls.state === 'blocked') {
        logger.warn(
          '  被 Google 判为不安全浏览器。常见成因：headless、代理 IP 被标记、新 profile 无历史 cookie、或该账号本身不存在（Google 会回落到同一个通用页反枚举）'
        );
      }
      return { state: cls.state, ok: false, detail: `登录前状态: ${cls.state}` };
    }

    // 账号选择列表
    const tile = page
      .locator(`div[data-identifier="${account.email}"], li[data-identifier="${account.email}"]`)
      .first();
    if (await tile.count().catch(() => 0)) {
      await tile.click().catch(() => {});
      logger.dim('  从账号选择列表进入');
      await sleep(800);
      continue;
    }
    await sleep(400);
  }

  if (!pwField) {
    await shot(page, account, 'login-no-password');
    await dumpDom(page, account, 'login-no-password');
    return { state: 'error', ok: false, detail: '找不到密码输入框' };
  }

  if (rowContainerLogin && !(await matchesContainerCredentialPage(page, account.email, 'pwd'))) return unconfirmedSession('different_account');
  await fillFirst(page, SEL.passwordInput, account.password, { timeout: 12000, label: '密码' });
  if (rowContainerLogin && !(await matchesContainerCredentialPage(page, account.email, 'pwd'))) return unconfirmedSession('different_account');
  // 步骤闸门：还在 identifier 页时只留 #passwordNext，避免点到首页的「下一步」把邮箱再提交一次
  await clickFirst(page, stepNextCandidates(SEL.passwordNext, page.url()), { timeout: 10000, label: '下一步(密码)' });
  logger.step(`[${account.email}] 已提交密码，等待结果`);

  // 3) 结果轮询
  let deadline = Date.now() + stepTimeout;
  let outcome = null;
  let otpTried = false;
  let recoveryTried = false;
  let selTried = false;
  let selFailed = false;
  let selWaitTicks = 0;
  const recoveryEmail = normalizeRecoveryEmail(account.recovery);
  const bumpTried = new Map(); // speedbump 路径 → 已点次数（连出多张，每张一次）

  while (Date.now() < deadline) {
    await sleep(900);
    const text = await pageText(page);
    const state = await classifyPage(page, text);

    if (state?.state === 'logged_in') {
      outcome = { state: 'logged_in', ok: true, detail: '登录成功' };
      break;
    }
    if (state?.state === 'bad_password' || state?.state === 'blocked' || state?.state === 'suspended' || state?.state === 'no_account') {
      outcome = { state: state.state, ok: false, detail: `命中: ${state.state}` };
      break;
    }
    // 未登录终态（含 myaccount → www.google.com/account/about 营销页）：明确失败，别熬到 unknown
    if (state?.state === 'logged_out') {
      outcome = { state: 'logged_out', ok: false, detail: '跳出登录流（未登录）' };
      break;
    }

    /* 暴力跳过（最高优先）：见 Skip / Cancel / Not now 就点。
       守卫：凭据输入页（密码/TOTP 框可见）不点；仅在离开登录挑战页（如进入 gds.google.com 设置手机号/家庭住址、speedbump 等）时放开 Cancel/取消。 */
    {
      const curU = page.url() || '';
      const curHost = parseUrl(curU)?.hostname || '';
      const onCredPage =
        (await page
          .locator(
            'input[type="password"]:visible, input[name="totpPin"]:visible, input#knowledge-preregistered-email-response:visible, input[name="knowledgePreregisteredEmailResponse"]:visible'
          )
          .count()
          .catch(() => 0)) > 0;
      const isSigninOrChallenge =
        curHost === 'accounts.google.com' &&
        /\/(?:signin\/(?:v\d+\/)?identifier|challenge\/|ServiceLogin)/i.test(curU) &&
        !/\/speedbump\/|\/interstitials\//i.test(curU);
      const allowCancel = !isSigninOrChallenge || state?.state === 'post_login_prompt' || /(^|\.)gds\.google\.com$/i.test(curHost);
      if (!onCredPage) {
        const n = await pumpSkipButtons(page, {
          rounds: 2,
          allowCancel,
          log: (m) => logger.step(`[${account.email}] ${m}`)
        });
        if (n) { deadline = Date.now() + stepTimeout; continue; }
      }
    }

    // 验证方式选择页（challenge/selection）：优先自动选 Google 身份验证器（有 totp），其次自动选确认辅助邮箱（有 recovery）。
    // 注意：点击后 Google 先发 batchexecute 再跳转（代理下约 3~6s），绝不能在跳转途中立即二次点击，
    // 否则第二轮 locator 会在挂起导航上卡满默认超时（45s）。
    const onSelection = await selectionVisible(page);
    const canAutoSelect = Boolean(account.totp || (recoveryEmail && !recoveryTried));
    if (onSelection && canAutoSelect && !selFailed) {
      if (!selTried) {
        selTried = true;
        let picked = null;
        let pickKind = '';
        if (account.totp) {
          logger.step(`[${account.email}] 2FA 方式选择页 → 自动选 Google 身份验证器`);
          picked = await clickFirst(page, SEL.authenticatorPick, { timeout: 8000, label: '身份验证器选项' });
          if (picked) pickKind = 'totp';
        }
        if (!picked && recoveryEmail && !recoveryTried) {
          logger.step(`[${account.email}] 验证方式选择页 → 自动选确认辅助邮箱`);
          picked = await clickFirst(page, SEL.recoveryEmailPick, { timeout: 8000, label: '辅助邮箱选项' });
          if (picked) pickKind = 'recovery';
        }
        if (picked) {
          await Promise.race([
            page.waitForURL((u) => !/\/challenge\/selection/.test(u.href), { timeout: 12000 }).catch(() => {}),
            waitAny(page, pickKind === 'recovery' ? SEL.recoveryEmailInput : SEL.totpInput, { timeout: 12000 })
          ]);
          deadline = Date.now() + stepTimeout;
          continue;
        }
        selFailed = true;
        logger.warn('  选择页未命中可用的自动验证选项（身份验证器/辅助邮箱），按常规轮询处理');
      } else if (++selWaitTicks <= 4) {
        // 已点击过，正在异步切往目标验证页：轻量等几拍，不要落入下方 verifyPage 人工等待
        await sleep(1200);
        continue;
      } else {
        selFailed = true;
      }
    }

    // 登录后引导/资料补全页（/speedbump/passkeyenrollment、gds.google.com 设置手机号/恢复邮箱/家庭住址 等）：
    // 扩展支持 Skip / Cancel / Not now / 跳过 / 取消；若遇到未知新引导页点不掉，直接走 ListAccounts 协议复核会话已生效即判成功！
    if (/\/speedbump\/|\/interstitials\/|selfie/i.test(page.url() || '') || state?.state === 'post_login_prompt') {
      const bumpKey = (page.url() || '').split('?')[0];
      const tries = bumpTried.get(bumpKey) || 0;
      if (tries < 3) {
        bumpTried.set(bumpKey, tries + 1);
        logger.step(`[${account.email}] 登录后引导页 → 尝试跳过/取消（${bumpKey.split('/').pop() || 'gds'}）`);
        const skipped = await clickFirst(
          page,
          [
            'button:has-text("Skip")',
            'button:has-text("Cancel")',
            'button:has-text("Not now")',
            'button:has-text("跳过")',
            'button:has-text("取消")',
            'button:has-text("暂不")',
            'button:has-text("以后再说")',
            'button:has-text("No thanks")',
            'button:has-text("不用了")',
            'button:has-text("Maybe later")',
            'button:has-text("Remind me later")',
            'button:has-text("稍后")',
            '[role="button"]:has-text("Skip")',
            '[role="button"]:has-text("Cancel")',
            '[role="button"]:has-text("Not now")',
            '[role="button"]:has-text("跳过")',
            '[role="button"]:has-text("取消")'
          ],
          { timeout: 4500, label: '引导页跳过/取消' }
        );
        if (skipped) {
          await sleep(1500);
          deadline = Date.now() + stepTimeout;
          continue;
        }
      }
      // 兜底：已在引导页且按钮未命中/连出新卡片时，直接用 ListAccounts 协议查本号 Cookie 是否已生效！
      const protoNow = await listBrowserAccountsProto(context, { allowNewTab: true }).catch(() => null);
      const validHit = protoNow?.ok
        ? protoNow.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email))
        : null;
      if (validHit) {
        logger.ok(`[${account.email}] 虽停留在引导页（${bumpKey.split('/').pop() || 'gds'}），但协议确认账号 Cookie 已生效 (authuser=${validHit.authuser})`);
        outcome = { state: 'logged_in', ok: true, authuser: validHit.authuser, detail: '登录成功（协议复核 Cookie 有效）' };
        break;
      }
    }
    if (rowContainerLogin && ['captcha','qr_challenge'].includes(state?.state)) return { ok: false, state: state.state, detail: `命中人机/验证挑战（${state.state}），已停止自动化` };
    /* 会话上限页在主轮询中后期现身（填完邮箱/翻完选择器才弹）：直接判负交调度层
       标满+改派，不进 verifyPage 分支被吞成 session_unconfirmed。 */
    if (state?.state === 'session_limit') {
      return { ok: false, state: 'session_limit', detail: '容器已达 Google 最大登录账号数（会话上限）' };
    }
    if (state?.state === 'captcha') {
      // 出现人机验证：窗口保留，最多 challengeWaitMs 等用户手动过 —— 与 needs_verification 同一套等待逻辑
      const human = await waitForHumanChallenge(page, account, cfg, '需要人工过验证码（窗口已保留）', context);
      if (human.ok) {
        outcome = { state: 'logged_in', ok: true, detail: '人工过验证码后登录成功' };
        break;
      }
      if (human.resolved) {
        // 验证码过了但还有后续步骤（TOTP / 电话确认 / 被拒页）：续一次窗口，继续轮询
        logger.dim(`  验证码已过，页面推进到 ${human.state}，继续轮询结果`);
        deadline = Date.now() + stepTimeout;
        continue;
      }
      outcome = { state: 'captcha', ok: false, detail: `出现人机验证（${human.detail}）` };
      break;
    }

    // 二维码挑战（/challenge/iap/qrcode）：先尝试降级成短信验证，成功就交给短信环节
    if (state?.state === 'qr_challenge' && !qrTried) {
      qrTried = true;
      logger.step(`[${account.email}] 命中二维码挑战，尝试降级成短信验证`);
      const qr = await tryDowngradeQr(page, context, account);
      if (qr.ok) {
        logger.ok(`  降级成功 [${qr.stage}] rid=${qr.rid} 短信页=${qr.smsOpenedWith || '?'}（${qr.detail}）`);
        outcome = {
          state: 'sms_required',
          ok: false,
          detail: qr.detail,
          rid: qr.rid,
          nextUrl: qr.nextUrl,
          stage: qr.stage,
          smsOpenedWith: qr.smsOpenedWith
        };
      } else {
        await shot(page, account, 'login-qr-downgrade-failed');
        outcome = { state: 'needs_verification', ok: false, detail: `二维码降级失败: ${qr.detail}` };
      }
      break;
    }

    const totpField = await waitAny(page, SEL.totpInput, { timeout: 400 });
    const kpePage =
      state?.state === 'recovery_email' ||
      Boolean(await waitAny(page, SEL.recoveryEmailInput.slice(0, 2), { timeout: 300 }));
    const verifyPage =
      state?.state === 'needs_verification' ||
      (kpePage && (!recoveryEmail || recoveryTried)) ||
      (await hasText(page, NEEDLE.verify));

    if (totpField && !otpTried) {
      if (rowContainerLogin && !(await matchesContainerCredentialPage(page, account.email, 'totp'))) return unconfirmedSession('verification');
      otpTried = true;
      logger.step(`[${account.email}] 需要二次验证码，尝试自动填写 TOTP`);
      const r = await autoTotp(page, account, rowContainerLogin);
      if (r.state === 'session_unconfirmed') return r;
      if (!r.ok) {
        outcome = { state: 'otp_required', ok: false, detail: r.reason };
        break;
      }
      deadline = Date.now() + stepTimeout;
      continue;
    }

    if (kpePage && recoveryEmail && !recoveryTried) {
      if (rowContainerLogin && !(await matchesContainerCredentialPage(page, account.email, 'kpe'))) return unconfirmedSession('verification');
      recoveryTried = true;
      logger.step(`[${account.email}] 需要确认辅助邮箱，尝试自动填写 recovery`);
      const r = await autoRecoveryEmail(page, account, rowContainerLogin);
      if (r.state === 'session_unconfirmed') return r;
      if (!r.ok) {
        outcome = { state: 'needs_verification', ok: false, detail: r.reason };
        break;
      }
      deadline = Date.now() + stepTimeout;
      continue;
    }

    // 账号配有 2FA 密钥或辅助邮箱，但密码后默认落在了手机提示/通行密钥/短信等其他挑战页（如 challenge/dp）：
    // 自动点「试试其他方式 / Try another way」切入 challenge/selection，再由上方自动选择 TOTP 或辅助邮箱！
    const canSwitchChallenge = Boolean(account.totp || (recoveryEmail && !recoveryTried));
    const curUrl = page.url() || '';
    const nonTotpChallengeMatch = !onSelection && !totpField && !kpePage && canSwitchChallenge
      ? curUrl.match(/\/challenge\/([a-z0-9_-]+)/i)
      : null;
    if (nonTotpChallengeMatch && !/^(totp|otp|pwd|kpe|selection|iap|recaptcha)$/i.test(nonTotpChallengeMatch[1])) {
      const chKey = `try_another:${nonTotpChallengeMatch[1].toLowerCase()}`;
      const chTries = bumpTried.get(chKey) || 0;
      if (chTries < 2) {
        bumpTried.set(chKey, chTries + 1);
        const targetKind = account.totp ? '2FA' : '辅助邮箱';
        logger.step(`[${account.email}] 当前为非 ${targetKind} 验证页（challenge/${nonTotpChallengeMatch[1]}），已配 ${targetKind} → 自动点「试试其他方式」`);
        const switched = await clickFirst(page, SEL.tryAnotherWay, { timeout: 4500, label: '试试其他方式' });
        if (switched) {
          await page
            .waitForURL((u) => /\/challenge\/(selection|totp|otp|kpe)/.test(u.href), { timeout: 6000 })
            .catch(() => sleep(1500));
          deadline = Date.now() + stepTimeout;
          continue;
        }
      }
    }

    const selectionActive = onSelection && canAutoSelect && !selFailed;
    if (verifyPage && !totpField && !selectionActive && !(kpePage && recoveryEmail && !recoveryTried)) {
      if (rowContainerLogin) {
        // 容器子号退出前必做一次协议级 ListAccounts 复核：若其实已通过认证、仅卡在某张未知过渡页，绝不误判失败/判死！
        const rescue = await listBrowserAccountsProto(context, { allowNewTab: true }).catch(() => null);
        const rescueHit = rescue?.ok
          ? rescue.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email))
          : null;
        if (rescueHit) {
          logger.ok(`[${account.email}] 页面疑似验证/引导页，但协议确认账号已登录且 Cookie 有效 (authuser=${rescueHit.authuser})`);
          return finalizeSuccess(
            page,
            context,
            account,
            { state: 'logged_in', ok: true, authuser: rescueHit.authuser, detail: '登录成功（协议复核 Cookie 有效）' },
            fopts
          );
        }
        return { ok: false, state: 'needs_verification', detail: '命中验证页（needs_verification），已停止自动化' };
      }
      // 验证页里可能挂着扫码二维码（g.co/verify 短链或 devicephoneverification/begin 直链）
      if (!qrTried && (await looksLikeQrChallenge(page))) {
        qrTried = true;
        logger.step(`[${account.email}] 验证页检测到二维码，尝试降级成短信验证`);
        const qr = await tryDowngradeQr(page, context, account);
        if (qr.ok) {
          logger.ok(`  降级成功 [${qr.stage}] rid=${qr.rid} 短信页=${qr.smsOpenedWith || '?'}（${qr.detail}）`);
          outcome = {
          state: 'sms_required',
          ok: false,
          detail: qr.detail,
          rid: qr.rid,
          nextUrl: qr.nextUrl,
          stage: qr.stage,
          smsOpenedWith: qr.smsOpenedWith
        };
          break;
        }
        logger.warn(`  二维码降级未成功: ${qr.detail}`);
        await shot(page, account, 'login-qr-downgrade-failed');
      }

      // 短信/设备确认一类，留给人工或按配置等待（captcha 走同一套 waitForHumanChallenge）
      const waitMs = Number(cfg.challengeWaitMs || 0);
      if (waitMs > 0) {
        if (!outcome || outcome.state !== 'needs_verification') {
          outcome = { state: 'needs_verification', ok: false, detail: '等待人工完成验证' };
        }
        const human = await waitForHumanChallenge(page, account, cfg, '需要人工验证', context);
        if (human.ok) {
          // 同上：验证页的人工接管成功也是成功出口，必须收尾落盘
          return finalizeSuccess(page, context, account, {
            state: 'logged_in',
            ok: true,
            waitedMs: human.waitedMs,
            resolved: true,
            detail: '人工接管后登录成功'
          }, fopts);
        }
        if (human.resolved) {
          logger.dim(`  验证页已推进（${human.state}），恢复自动登录轮询`);
          outcome = null;
          deadline = Date.now() + stepTimeout;
          continue;
        }
      }
      if (!outcome || outcome.state !== 'needs_verification') {
        outcome = { state: 'needs_verification', ok: false, detail: '需要短信/设备确认' };
      }
      if (waitMs === 0) break;
    }
  }

  if (!outcome) {
    outcome = { state: 'unknown', ok: false, detail: '等待登录结果超时' };
  }

  // 4) 短信环节：二维码降级成功后，由接码平台接管（config.sms.enabled 打开才生效）
  if (outcome?.state === 'sms_required' && config.sms?.enabled && !opts.skipSms) {
    logger.step(`[${account.email}] 短信验证阶段：接码平台接管`);
    const sms = await runSmsVerification(page, account, opts.sms || {});
    if (sms.ok) {
      logger.ok(`  [${account.email}] 接码成功（${sms.phone} / 激活 ${sms.activationId}）`);
      outcome = {
        state: 'logged_in',
        ok: true,
        detail: sms.detail,
        phone: sms.phone,
        activationId: sms.activationId
      };
      await sleep(2000);
    } else {
      logger.warn(`  [${account.email}] 接码失败: ${sms.detail}`);
      outcome = {
        ...outcome,
        detail: `${outcome.detail} / 接码失败: ${sms.detail}`,
        smsState: sms.state,
        phone: sms.phone
      };
    }
  }

  if (outcome.ok) {
    // 唯一的成功收尾实现，见 finalizeSuccess()。别再在这里内联一份 —— 内联版本一旦被
    // 提前 return 绕过，storageState 就不落盘（这就是那个 bug 的成因）。
    return finalizeSuccess(page, context, account, outcome, fopts);
  }

  // 终局兜底：凡非明确凭据/封号错误（如超时 unknown、误判 needs_verification 等），
  // 在判败前走一次 ListAccounts 协议查浏览器当前账号列表——只要本号已在列表里且 Cookie 有效，即刻翻案为登录成功！
  if (!['bad_password', 'no_account', 'suspended'].includes(outcome.state)) {
    const rescue = await listBrowserAccountsProto(context, { allowNewTab: true }).catch(() => null);
    const rescueHit = rescue?.ok
      ? rescue.accounts.find((a) => a.valid && sameGoogleAccount(a.email, account.email))
      : null;
    if (rescueHit) {
      logger.ok(`[${account.email}] 页面未跳回主页（${outcome.state}），但会话列表协议确认已登录有效 (authuser=${rescueHit.authuser})，自动修正为登录成功`);
      return finalizeSuccess(
        page,
        context,
        account,
        { state: 'logged_in', ok: true, authuser: rescueHit.authuser, detail: '登录成功（会话列表协议复核有效）' },
        fopts
      );
    }
  }

  await shot(page, account, `login-${outcome.state}`);
  await dumpDom(page, account, `login-${outcome.state}`);
  logger.warn(`[${account.email}] 登录未成功: ${outcome.state} ${outcome.detail}`);
  return outcome;
}
