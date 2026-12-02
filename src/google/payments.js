import { config } from '../config.js';
import { sleep } from '../util/fsx.js';
import { logger } from '../util/log.js';
import { clickFirst, goto, hasText, pageText, shot, dumpDom, waitAny } from './common.js';

const CLOSE_ENTRY = [
  'a:has-text("关闭支付资料")',
  'button:has-text("关闭支付资料")',
  'div[role="button"]:has-text("关闭支付资料")',
  'a:has-text("关闭付款资料")',
  'button:has-text("关闭付款资料")',
  'a:has-text("Close payments profile")',
  'button:has-text("Close payments profile")',
  'a:has-text("Close payment profile")',
  'a[href*="close"]:has-text("关闭")'
];

const CONFIRM_BUTTON = [
  'button:has-text("关闭支付资料")',
  'button:has-text("确认关闭")',
  'button:has-text("关闭")',
  'div[role="dialog"] button:has-text("关闭")',
  'button:has-text("Close payments profile")',
  'button:has-text("Close")',
  'button:has-text("Confirm")',
  'div[role="button"]:has-text("确认")'
];

const NOT_SETUP = [
  '添加付款方式',
  '设置您的支付资料',
  '设置付款资料',
  'Get started',
  'Add a payment method',
  'Add payment method',
  '创建支付资料',
  'Create a payments profile'
];

const CLOSED = ['支付资料已关闭', '付款资料已关闭', '已关闭支付资料', 'payments profile is closed', 'Payments profile closed', '关闭成功'];

/**
 * 关闭当前账号的 Google 支付资料。
 * @returns {Promise<{state:string, ok:boolean, detail:string}>}
 */
export async function closePaymentsProfile(account, page, opts = {}) {
  const cfg = config.payments || {};
  const url = opts.url || cfg.settingsUrl;
  logger.step(`[${account.email}] 打开支付资料设置`);

  try {
    await goto(page, url, { timeout: 45000, tries: 2 });
  } catch (e) {
    return { state: 'error', ok: false, detail: `支付页面打不开: ${e.message}` };
  }
  await sleep(1800);

  if (/accounts\.google\.com/.test(page.url())) {
    return { state: 'need_login', ok: false, detail: '被重定向到登录页，会话已失效' };
  }

  // 需要重新输入密码
  const pw = await waitAny(page, ['input[type="password"]'], { timeout: 1200 });
  if (pw) {
    return { state: 'need_reauth', ok: false, detail: '支付页要求重新验证密码' };
  }

  const text0 = await pageText(page, 8000);

  if (await hasText(page, CLOSED)) {
    logger.ok(`[${account.email}] 支付资料已是关闭状态`);
    return { state: 'already_closed', ok: true, detail: '支付资料已处于关闭状态' };
  }

  const entry = await clickFirst(page, CLOSE_ENTRY, { timeout: 8000, label: '关闭支付资料入口' });

  if (!entry) {
    // 没有任何支付资料（页面只有"添加付款方式"）
    if (await hasText(page, NOT_SETUP)) {
      logger.ok(`[${account.email}] 未建立支付资料，无需关闭`);
      await shot(page, account, 'payments-not-setup');
      return { state: 'no_profile', ok: true, detail: '该账号没有支付资料' };
    }
    await shot(page, account, 'payments-no-entry');
    await dumpDom(page, account, 'payments-no-entry');
    return { state: 'error', ok: false, detail: `找不到"关闭支付资料"入口（页面 ${text0.length} 字）` };
  }

  await sleep(1500);

  // 关闭流程：可能先让选原因（下拉/单选），再确认
  try {
    const selects = page.locator('select');
    if (await selects.count()) {
      const sel = selects.first();
      const opts2 = await sel.locator('option').evaluateAll((els) => els.map((e) => e.value)).catch(() => []);
      const idx = Math.min(cfg.closeReasonIndex || 0, Math.max(0, opts2.length - 1));
      if (opts2.length) {
        await sel.selectOption(opts2[idx]).catch(() => {});
        logger.dim(`  已选择关闭原因 index=${idx}`);
        await sleep(600);
      }
    }
  } catch {
    /* 没有下拉就跳过 */
  }

  // 勾选"我了解"一类的复选框
  try {
    const cb = page.locator('input[type="checkbox"]').first();
    if (await cb.count()) {
      if (!(await cb.isChecked().catch(() => true))) await cb.check({ timeout: 3000 }).catch(() => {});
      logger.dim('  已勾选确认项');
    }
  } catch {
    /* ignore */
  }

  const confirmed = await clickFirst(page, CONFIRM_BUTTON, { timeout: 12000, label: '确认关闭' });
  if (!confirmed) {
    await shot(page, account, 'payments-no-confirm');
    await dumpDom(page, account, 'payments-no-confirm');
    return { state: 'error', ok: false, detail: '找不到确认关闭按钮' };
  }

  // 有些版本还要再确认一次
  await sleep(1200);
  await clickFirst(page, ['div[role="dialog"] button:has-text("关闭")', 'button:has-text("确认")', 'button:has-text("Close")'], {
    timeout: 2500,
    label: '二次确认'
  });

  const deadline = Date.now() + 20000;
  let result = null;
  while (Date.now() < deadline) {
    await sleep(1000);
    if (await hasText(page, CLOSED)) {
      result = { state: 'closed', ok: true, detail: '支付资料已关闭' };
      break;
    }
    if (await hasText(page, NOT_SETUP)) {
      result = { state: 'closed', ok: true, detail: '支付资料已关闭（页面回到未设置状态）' };
      break;
    }
    if (await hasText(page, ['无法关闭', '不能关闭', '尚有余额', '未结清', 'outstanding balance', 'can\'t be closed'])) {
      const t = await pageText(page, 3000);
      result = { state: 'blocked', ok: false, detail: `Google 拒绝关闭: ${t.split('\n').slice(0, 4).join(' / ')}` };
      break;
    }
  }
  if (!result) result = { state: 'unknown', ok: false, detail: '等待关闭结果超时' };

  await shot(page, account, `payments-${result.state}`);
  if (result.ok) logger.ok(`[${account.email}] ${result.detail}`);
  else {
    logger.warn(`[${account.email}] 关闭支付资料失败: ${result.state} ${result.detail}`);
    await dumpDom(page, account, `payments-${result.state}`);
  }
  return result;
}

/** 只做状态探测：有/无支付资料 */
export async function probePaymentsProfile(account, page) {
  try {
    await goto(page, config.payments?.settingsUrl, { timeout: 40000, tries: 1 });
    await sleep(1200);
    if (await hasText(page, CLOSED)) return { ok: true, state: 'closed' };
    if (await hasText(page, NOT_SETUP)) return { ok: true, state: 'none' };
    if (await hasText(page, ['付款方式', 'Payment methods', '支付方式'])) return { ok: true, state: 'active' };
    return { ok: true, state: 'unknown' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
