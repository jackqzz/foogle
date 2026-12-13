import { config } from '../config.js';
import { sleep } from '../util/fsx.js';
import { logger } from '../util/log.js';
import { paymentObserver } from './payment-observer.js';

const PAY = 'https://pay.google.com';
const ENTRY = /^(?:关闭(?:付款|支付)资料|close payments? profile)$/i;
const CLOSED = /^(?:(?:your )?payments? profile (?:(?:is|has been) )?closed|(?:付款|支付)资料已关闭|已关闭(?:付款|支付)资料)[.。!！]?$/im;
const BLOCKED = /(?:payments? profile|profile) (?:cannot|can't|can’t) be closed|(?:cannot|can't|can’t) close (?:your |this )?payments? profile|outstanding balance|无法关闭|不能关闭|尚有余额|未结清/i;
const SETUP = /create a payments? profile|add (?:a )?payment method|创建支付资料|添加付款方式|设置付款资料/i;
const REAUTH = /verify (?:it.s you|your identity)|confirm your identity|验证您的身份|确认是您本人/i;
const REVIEW = /close (?:your )?payments? profile|关闭(?:付款|支付)资料|reason for closing|关闭原因/i;
const terminal = (state, detail) => ({ state, detail, ok: ['already_closed', 'closed', 'no_profile'].includes(state) });
const interrupted = () => terminal('interrupted', '付款页面已关闭，本次操作未核实');

// Read rendered evidence only. Never return page contents to the job or log.
async function inspectFrame(frame) {
  try {
    const url = new URL(frame.url());
    if (url.origin === 'https://accounts.google.com') return 'need_reauth';
    if (![PAY, 'https://payments.google.com'].includes(url.origin)) return 'unknown';
    const { text, password, dialog } = await frame.evaluate(() => {
      const visible = sel => Array.from(document.querySelectorAll(sel)).some(el =>
        el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      return {
        text: document.body?.innerText || '',
        password: visible('input[type=password]'),
        dialog: visible('dialog[open], [role=dialog], [aria-modal=true]')
      };
    });
    if (password || REAUTH.test(text)) return 'need_reauth';
    if (BLOCKED.test(text)) return 'blocked';
    if (CLOSED.test(text) && !text.split('\n').some(line => ENTRY.test(line.trim()))) return 'closed';
    if (/\/home\/signup\/?$/.test(url.pathname) && SETUP.test(text)) return 'none';
    if (REVIEW.test(text) && (dialog || frame.parentFrame() || !/\/home\/settings\/?$/.test(url.pathname))) return 'review';
    return 'unknown';
  } catch { return 'unknown'; } // A navigation can destroy the execution context.
}

function entryLink(page) {
  // The settings link opens the flow. Do not click buttons, consent controls or dialog actions.
  return page.locator('a:visible').filter({ hasText: ENTRY });
}

async function readSettings(page, url, waitMs) {
  if (new URL(url).origin !== PAY) return 'unexpected_page';
  const response = await page.goto(url, {waitUntil:'domcontentloaded', timeout:45000});
  if (!response?.ok()) return 'load_failed';
  const until = Date.now() + waitMs;
  do {
    if (page.isClosed()) return 'interrupted';
    const state = await inspectFrame(page.mainFrame());
    if (state !== 'unknown') return state;
    const current = new URL(page.url());
    if (current.origin !== PAY || !/\/home\/settings\/?$/.test(current.pathname)) return 'unexpected_page';
    const count = await entryLink(page).count();
    if (count > 1) return 'ambiguous';
    if (count === 1) return 'active';
    await sleep(200);
  } while (Date.now() < until);
  return 'no_entry';
}

async function observePages(observer) {
  let pending;
  for (const [tab, source] of observer.windows) {
    if (tab.isClosed() || source === 'recheck') continue;
    for (const frame of tab.frames()) {
      const embedded = !!frame.parentFrame();
      if (embedded) {
        const handle = await frame.frameElement().catch(() => null);
        if (!handle) continue;
        const visible = await handle.isVisible().catch(() => false);
        await handle.dispose().catch(() => {});
        if (!visible) continue;
      }
      const state = await inspectFrame(frame);
      const where = (source === 'popup' ? '新窗口' : '当前窗口') + (embedded ? '的嵌入页面' : '');
      if (state === 'blocked' || state === 'need_reauth') return {state, where};
      if (state === 'closed' || (state === 'none' && !embedded && source === 'main')) return {state, where};
      if (state === 'review') pending = {state:'review', where, tab};
    }
  }
  return pending || {state:'unknown'};
}

async function verifyResult(page, url, observer, waitMs) {
  observer.phase('recheck');
  const check = await page.context().newPage();
  try {
    observer.attach(check, 'recheck');
    const fresh = await readSettings(check, url, waitMs);
    if (['closed','none'].includes(fresh)) return terminal('closed', '已重新读取付款设置，确认付款资料已关闭');
    return terminal('unconfirmed', '设置页未能复核关闭结果，请人工核对，未计入成功');
  } finally { await check.close().catch(() => {}); }
}

async function runReview(page, observer, {url=config.payments?.settingsUrl, waitMs=12000, reviewMs=90000, onReview} = {}) {
  const initial = await readSettings(page, url, waitMs);
  switch (initial) {
    case 'closed': return terminal('already_closed', '付款资料已处于关闭状态');
    case 'none': return terminal('no_profile', '设置页已转到新建付款资料，无需关闭');
    case 'interrupted': return interrupted();
    case 'blocked': return terminal('blocked', '付款设置提示当前无法关闭，请核对限制');
    case 'need_reauth': return terminal('need_reauth', '付款设置要求登录或验证身份，请在浏览器中核对');
    case 'active': {
      observer.phase('entry');
      try {
        await entryLink(page).click({timeout:4000});
      } catch {
        if (page.isClosed()) return interrupted();
        return terminal('entry_failed', '关闭入口无法安全点击，未重试，请核对遮挡或页面变化');
      }
      break;
    }
    case 'review': break;
    case 'ambiguous': return terminal(initial, '存在多个付款资料入口，请人工核对');
    case 'no_entry': return terminal(initial, '未发现明确的关闭入口，无法确认付款资料状态');
    default: return terminal(initial, '未能读取预期的付款设置页面');
  }
  observer.phase('observe');
  let deadline = Date.now() + waitMs;
  let prompt = '', target;
  do {
    if (page.isClosed()) return interrupted();
    const {state, where, tab} = await observePages(observer);
    if (state === 'closed' || state === 'none') return verifyResult(page, url, observer, waitMs);
    if (state === 'blocked') return terminal('blocked', `${where}提示当前无法关闭，请核对付款限制`);
    if (state === 'need_reauth') return terminal('need_reauth', `${where}要求验证身份，请在浏览器中核对`);
    if (target?.isClosed()) return interrupted();
    if (state === 'review' && !prompt) {
      observer.phase('review');
      target = tab;
      prompt = `请在${where}核对账号和付款资料，按需手动确认关闭整份资料`;
      await onReview?.(prompt);
      deadline = Date.now() + reviewMs;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  if (page.isClosed() || target?.isClosed()) return interrupted();
  if (prompt) return terminal('payment_review', `未核实关闭结果。${prompt}`);
  if ([...observer.windows.values()].includes('popup')) {
    return terminal('unexpected_page', '出现新窗口，但未识别到付款确认界面，请人工核对');
  }
  return terminal('no_transition', '点击入口后未观察到确认界面或关闭结果，未重复点击');
}

export async function closePaymentsProfile(account, page, opts = {}) {
  const observer = paymentObserver(page);
  let result;
  try {
    result = await runReview(page, observer, opts);
  } catch {
    result = page.isClosed() ? interrupted() : terminal('unconfirmed', '读取付款设置时发生异常，无法核实关闭结果');
  } finally {
    observer.phase(result?.state || 'unconfirmed');
    observer.stop();
  }
  logger.dim(`付款资料核对 ${result.state}`, {trace:observer.trace});
  return { ...result, trace:observer.trace };
}

export async function probePaymentsProfile(account, page) {
  try {
    const state = await readSettings(page, config.payments?.settingsUrl, 8000);
    return { ok:['active','closed','none'].includes(state), state };
  } catch { return {ok:false, state:'unknown', error:'无法读取付款资料设置'}; }
}
