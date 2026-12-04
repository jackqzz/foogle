/* ------------------------------------------------------------------ *
 * 母号状态侦察：登录成功后自动拉取家庭组 / 付款资料状态，给用户决策后续操作。
 *
 * 侦察原理（无公开 API，全是只读页面信号，零副作用）：
 *   - 家庭：myaccount.google.com/family/details
 *     · 有「邀请家庭成员」按钮 → 已是家庭管理员（在组里）
 *     · 有「创建家庭」类入口 → 不在任何家庭组
 *   - 付款资料：pay.google.com 设置页
 *     · 有「关闭支付资料」入口 → 资料处于开启状态（这正是关闭自动化找的第一个按钮）
 *     · 没有 → 已关闭/从未有过
 * 选择器与 family.js/payments.js 的自动化共用同一套文案证据，天生存量对齐。
 * ------------------------------------------------------------------ */

import { config } from '../config.js';
import { goto, pageText, hasText } from './common.js';
import { logger } from '../util/log.js';
import { sameGoogleAccount } from '../util/gmail.js';
import { probeFamilyProto, probePaymentsProto, probeSubscriptionProto, withHlEn } from './probe-proto.js';

const FAMILY_CREATE_HINTS = ['创建家庭', '开始使用家庭', '建立家庭', 'Create family', 'Get started', '创建家庭群组'];
const FAMILY_INVITE_HINTS = ['邀请家庭成员', '邀请成员', '添加家庭成员', 'Invite family member', 'Invite member', 'Add family member'];
const PAYMENTS_CLOSE_HINTS = ['关闭支付资料', '关闭付款资料', 'Close payments profile', 'Close payment profile'];

/** 家庭组侦察。返回 { state, memberCount, memberHints, detail }
 *  选择器经真实母号页面校准（2026-12-02，英文界面）：
 *  - 满员家庭没有邀请按钮（Google 藏了），不能用按钮当主信号
 *  - 主信号 = 角色行文本：「Family manager / 家庭管理员」；成员行 = 独立一行「Member / 成员」 */
export async function probeFamily(page, { accountEmail = '' } = {}) {
  const url = withHlEn(config.family?.detailsUrl || 'https://myaccount.google.com/family/details');
  const out = { state: 'unknown', memberCount: null, capacity: 6, full: false, members: [], detail: '', url: '', checkedAt: Date.now() };
  try {
    await goto(page, url, { timeout: 40000, tries: 1 });
    await page.waitForTimeout(3000);
    out.url = page.url();
    if (/accounts\.google\.com/.test(out.url)) {
      out.state = 'not_logged_in';
      out.detail = '被重定向到登录页';
      return out;
    }
    const text = await pageText(page, 8000);
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    // 成员行：整行就是角色标签（实测格式：名字一行、角色一行）
    // 成员行位置：逐行扫记录索引（indexOf 对重复文本会全命中第一行，实测踩过）
    const memberIdx = [];
    lines.forEach((l, i) => { if (/^(Member|成员)$/i.test(l)) memberIdx.push(i); });
    const isManager = lines.some((l) => /family manager|家庭管理员|家庭组管理员/i.test(l));
    if (isManager) {
      out.state = 'manager';
      out.memberCount = memberIdx.length || null;
      const total = (out.memberCount || 0) + 1; // +1 = 管理员自己
      out.full = total >= 6;
      // 成员名字 = 每个 Member 行的上一行（实测 DOM 顺序）
      out.members = memberIdx
        .map((i) => lines[i - 1])
        .filter((n) => n && !/^(Member|成员)$/i.test(n))
        .slice(0, 10);
      // 必须在离开 family/details 页之前先读 Google One 家庭共享态！
      // （旧实现把这段放在成员详情页 goto 循环后面，导致凡有成员的家庭都在 /family/member/g/<id> 页误判为 off）
      try {
        const shared = await page.evaluate(() => {
          if (document.querySelector('a[href*="stopgoogleonesharing"]')) return true;
          return [...document.querySelectorAll('a')].some((a) => /^stop sharing$|^停止共享$/i.test((a.innerText || '').trim()));
        });
        out.sharing =
          shared ||
          (await hasText(page, [
            'This plan is being shared',
            'being shared with your family',
            '正在与家人共享',
            '正在与家庭成员共享',
            '套餐正在与家人共享'
          ]))
            ? 'on'
            : 'off';
      } catch {
        out.sharing = 'unknown';
      }
      // 成员链接：family/member/g/<id> 锚点（实证结构 2026-12-02），文本格式「名字 | Member」。
      // 踢人自动化的精准瞄准靠 href——同名成员靠名字分辨不了
      try {
        out.memberRefs = await page.evaluate(() => {
          const as = [...document.querySelectorAll('a[href*="family/member/"]')];
          return as
            .map((a) => {
              const t = (a.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean);
              const roleIdx = t.findIndex((x) => /^(Member|成员)$/i.test(x));
              if (roleIdx < 0) return null; // 管理员本人那条没有 Member 行
              return { name: t[roleIdx - 1] || t[0] || '', href: (a.href || '').split('?')[0] };
            })
            .filter(Boolean)
            .slice(0, 10);
        });
      } catch {
        out.memberRefs = [];
      }
      // 邮箱富化：优先同源并发 fetch 抓 SSR HTML 中的邮箱（免逐页跳转），缺失项再回退单页导航
      if (Array.isArray(out.memberRefs) && out.memberRefs.length) {
        const targets = out.memberRefs.slice(0, 6);
        try {
          const fetchedEmails = await page.evaluate(async (hrefs) => {
            const decode = (h) => h.replace(/&#64;/g, '@').replace(/\\u0040/gi, '@').replace(/&#46;/g, '.');
            return Promise.all(
              hrefs.map(async (h) => {
                try {
                  const u = h.includes('?') ? h : `${h}?hl=en`;
                  const r = await fetch(u, { credentials: 'include' });
                  const html = decode(await r.text());
                  return [...new Set((html.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((e) => e.toLowerCase()))];
                } catch {
                  return [];
                }
              })
            );
          }, targets.map((r) => r.href));
          fetchedEmails.forEach((list, idx) => {
            const picked = (list || []).find((em) => !accountEmail || !sameGoogleAccount(em, accountEmail));
            if (picked) targets[idx].email = picked;
          });
        } catch {
          /* 同源并发提取异常则回退逐页访问 */
        }
        for (const ref of targets) {
          if (ref.email) continue;
          try {
            await goto(page, withHlEn(ref.href), { timeout: 25000, tries: 1 });
            await page.waitForTimeout(1600);
            const mtxt = await pageText(page, 4000);
            const all = (mtxt.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((e) => e.toLowerCase());
            const picked = all.find((em) => !accountEmail || !sameGoogleAccount(em, accountEmail));
            if (picked) ref.email = picked;
          } catch {
            /* 单成员失败不拖累整体 */
          }
        }
      }
      out.detail = `家庭管理员，成员 ${out.memberCount ?? '?'}/5${out.full ? '（已满员）' : ''}${out.sharing === 'on' ? '，共享已开' : ''}`;
    } else if (await hasText(page, FAMILY_CREATE_HINTS)) {
      out.state = 'no_family';
      out.detail = '未加入/未创建家庭组';
    } else if (memberIdx.length && !isManager) {
      // 在别人家庭里当成员（母号不该是这状态，但如实上报）
      out.state = 'member_of_other';
      out.memberCount = memberIdx.length;
      out.detail = '是别人家庭组的成员（不是管理员）';
    } else {
      out.detail = '页面特征不明显，需人工看一眼';
    }
  } catch (e) {
    out.state = 'error';
    out.detail = String(e.message || e).split('\n')[0].slice(0, 120);
  }
  return out;
}

/** 付款资料侦察。返回 { state, detail } */
export async function probePayments(page) {
  const url = config.payments?.settingsUrl;
  const out = { state: 'unknown', detail: '', url: '', checkedAt: Date.now() };
  try {
    await goto(page, url, { timeout: 40000, tries: 1 });
    await page.waitForTimeout(2500);
    out.url = page.url();
    if (/accounts\.google\.com/.test(out.url)) {
      out.state = 'not_logged_in';
      out.detail = '被重定向到登录页';
      return out;
    }
    // 实证校准（2026-12-02）：无资料的账号被重定向到 /home/signup「Add a payment method」，
    // URL 信号比按钮更靠前——先判 URL 再看关闭入口
    if (/\/home\/signup/.test(out.url)) {
      out.state = 'closed_or_none';
      out.detail = '无付款资料（跳转注册页，从未开通或已关闭）';
    } else if (await hasText(page, PAYMENTS_CLOSE_HINTS)) {
      out.state = 'open';
      out.detail = '付款资料开启中（存在「关闭支付资料」入口）';
    } else {
      out.state = 'closed_or_none';
      out.detail = '未发现付款资料（已关闭或从未开通）';
    }
  } catch (e) {
    out.state = 'error';
    out.detail = String(e.message || e).split('\n')[0].slice(0, 120);
  }
  return out;
}

/* 续费/状态语义行：英文 "Renews/Expires/Cancels on ..."，中文 「续订/到期/取消」 */
const SUB_RENEW_LINE = /^(renews?|expires?|cancels?|ends?)\b|^续订|^到期|^取消/i;

/** 订阅侦察（2026-12-02 双源实证校准）：
 *  源1 myaccount.google.com/subscriptions —— Google 托管订阅（YouTube Premium 等）
 *    卡片文本结构实证：名字行 / 类型行(Family subscription) / "Renews on Jan 1, 2027"
 *    → 抓续费行，名字=续费行-2，类型=续费行-1
 *  源2 one.google.com/home —— Google One/AI 套餐（AI Ultra 在这，不进 subscriptions 页）
 *    "Current plan" 后跟随短行拼出套餐名（实证：Google AI / Ultra 两行），
 *    "Member since <date>" 是开通日。AI Ultra 的续费日 ≈ 同窗 YouTube Premium 续费日（同计费周期）
 *  状态语义：active=至少抓到一项 / none=两源皆空 / 其余同 family/payments */
export async function probeSubscription(page) {
  const out = { state: 'unknown', items: [], evidence: [], detail: '', url: '', checkedAt: Date.now() };
  try {
    // —— 源1：Google 托管订阅（带续费日期） ——
    await goto(page, 'https://myaccount.google.com/subscriptions', { timeout: 40000, tries: 1 });
    await page.waitForTimeout(3000);
    out.url = page.url();
    if (/accounts\.google\.com/.test(out.url)) {
      out.state = 'not_logged_in';
      out.detail = '被重定向到登录页';
      return out;
    }
    const text = await pageText(page, 10000);
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    lines.forEach((l, i) => {
      if (!SUB_RENEW_LINE.test(l) || l.length > 120) return;
      const type = lines[i - 1] && lines[i - 1].length < 60 ? lines[i - 1] : '';
      const name = lines[i - 2] && lines[i - 2].length < 80 ? lines[i - 2] : type;
      if (!name || SUB_RENEW_LINE.test(name)) return;
      out.items.push({ name, note: type !== name ? type : '', renew: l, source: 'subscriptions' });
    });
    out.evidence = lines.filter((l) => SUB_RENEW_LINE.test(l)).slice(0, 6);

    // —— 源2：Google One/AI 套餐 ——
    try {
      await goto(page, 'https://one.google.com/home', { timeout: 35000, tries: 1 });
      await page.waitForTimeout(3500);
      if (!/accounts\.google\.com/.test(page.url())) {
        const oneLines = (await pageText(page, 8000)).split('\n').map((l) => l.trim()).filter(Boolean);
        const cpIdx = oneLines.findIndex((l) => /^current plan$|^当前套餐|^当前方案/i.test(l));
        if (cpIdx >= 0) {
          // 套餐名 = 后续短行，最多拼 3 行，遇到动词行（View/Manage/Member since）即停
          const parts = [];
          for (let j = cpIdx + 1; j < Math.min(cpIdx + 4, oneLines.length); j++) {
            const l = oneLines[j];
            if (/^(view|manage|member since|storage|hi,)/i.test(l) || l.length > 40) break;
            parts.push(l);
          }
          const planName = parts.join(' ');
          const since = (oneLines.find((l) => /^member since/i.test(l)) || '').replace(/^member since\s*/i, '');
          if (planName && !out.items.some((x) => x.name === planName)) {
            out.items.unshift({ name: planName, note: since ? `开通于 ${since}` : '', renew: '', source: 'one', memberSince: since });
          }
        }
      }
    } catch {
      /* one 源失败不拖累 subscriptions 源的结果 */
    }

    if (out.items.length) {
      out.state = 'active';
      const withDate = out.items.filter((x) => x.renew).length;
      out.detail = `${out.items.length} 项订阅，${withDate} 项抓到续费日期`;
    } else {
      out.state = 'none';
      out.detail = '两个来源都未发现订阅';
    }
  } catch (e) {
    out.state = 'error';
    out.detail = String(e.message || e).split('\n')[0].slice(0, 120);
  }
  return out;
}

/** 权威开关复核：读取 one.google.com/settings?hl=en 的「Share Google One with family」switch 状态。
 *  仅当账号已是家庭管理员、存在 Google One/AI 套餐且 details 页未检测到共享时兜底调用。
 *  返回 true / false / null。 */
export async function probeOneSharingSwitch(page) {
  try {
    await page.goto('https://one.google.com/settings?hl=en', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForSelector('[role="switch"]', { timeout: 5000 }).catch(() => {});
    return await page.evaluate(() => {
      const els = [...document.querySelectorAll('[role="switch"]')];
      const el = els.find((e) =>
        /share google one|与家人共享|与家庭成员共享/i.test(`${e.innerText || ''} ${e.getAttribute('aria-label') || ''}`)
      );
      if (!el) return null;
      return el.getAttribute('aria-checked') === 'true';
    });
  } catch {
    return null;
  }
}

/** 快速刷新家庭状态（协议优先，回落 DOM 版） */
export async function probeFamilyFast(page, { accountEmail = '' } = {}) {
  const protoF = await probeFamilyProto(page, config.family?.detailsUrl, { accountEmail }).catch(() => null);
  return protoF || (await probeFamily(page, { accountEmail }));
}

/** 母号登录成功后的完整侦察入口。所有失败都吞掉降级为 unknown，绝不影响登录主链路。
 *  协议优先（2026-12-03）：fetch+离线解析免渲染等待、成员邮箱并行富化；
 *  proto 返回 null（SSR 空壳/特征不足/跨源失败）自动回落 DOM 探测——最坏=原行为。 */
export async function inspectMaster(account, page) {
  const result = { checkedAt: Date.now() };
  try {
    result.family = await probeFamilyFast(page, { accountEmail: account?.email || '' });
    logger.dim(`[${account.email}] 家庭组侦察: ${result.family.state} ${result.family.detail}${result.family.proto ? '（协议）' : ''}`);
  } catch (e) {
    result.family = { state: 'error', detail: String(e.message || e).slice(0, 100), checkedAt: Date.now() };
  }
  try {
    const protoP = await probePaymentsProto(page, config.payments?.settingsUrl).catch(() => null);
    result.payments = protoP || await probePayments(page);
    logger.dim(`[${account.email}] 付款资料侦察: ${result.payments.state} ${result.payments.detail}${result.payments.proto ? '（协议）' : ''}`);
  } catch (e) {
    result.payments = { state: 'error', detail: String(e.message || e).slice(0, 100), checkedAt: Date.now() };
  }
  try {
    const protoS = await probeSubscriptionProto(page).catch(() => null);
    result.subscription = protoS || await probeSubscription(page);
    logger.dim(`[${account.email}] 订阅侦察: ${result.subscription.state} ${result.subscription.detail}${result.subscription.proto ? '（协议）' : ''}`);
  } catch (e) {
    result.subscription = { state: 'error', detail: String(e.message || e).slice(0, 100), checkedAt: Date.now() };
  }
  // 二次权威校验：若有 Google One / AI Ultra / AI Pro 套餐，但 details 页未检出共享已开，
  // 顺路（当前已在 one.google.com 源）查 one.google.com/settings 真实开关，彻底杜绝漏判“待开共享”
  try {
    const hasOneSub = (result.subscription?.items || []).some(
      (it) => it?.source === 'one' || /google one|ai ultra|ai pro/i.test(String(it?.name || ''))
    );
    if (result.family?.state === 'manager' && result.family.sharing !== 'on' && hasOneSub) {
      const sw = await probeOneSharingSwitch(page);
      if (sw === true) {
        result.family.sharing = 'on';
        if (!/共享已开/.test(result.family.detail || '')) {
          result.family.detail = `${result.family.detail || ''}，共享已开`.replace(/^，/, '');
        }
        logger.dim(`[${account.email}] Google One 设置页权威复核: 家庭共享已开启`);
      } else if (sw === false) {
        result.family.sharing = 'off';
      }
    }
  } catch {
    /* 兜底复核失败不影响主侦察结果 */
  }
  return result;
}
