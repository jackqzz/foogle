/**
 * 母号侦察协议层：同源 fetch + 离线 DOM 解析，替代「导航→等渲染→读 innerText」。
 *
 * 架构动机（2026-12-03 用户指令「全盘协议化」）：
 *   ① 免渲染等待——domcontentloaded 一次导航建立同源上下文，之后全部 fetch 取 SSR HTML；
 *   ② 成员邮箱富化并行化——原实现逐成员顺序导航 ≈4s×N，协议化后同页并发 fetch ≈1-2s 全部；
 *   ③ 提取逻辑不变——行语义（Member/manager/Renews/Current plan）原样沿用，
 *      只是文本来源从渲染 innerText 换成 newline-preserving textContent。
 *
 * 失败语义（与 uplevel-proto 同一契约）：取数不足/特征全无 → null → 调用方回落 DOM 探测。
 * 最坏情况 = 永远回落 = 今天的行为，零回归风险。
 *
 * 跨域纪律：fetch 受同源策略约束——page 必须先落在目标 origin 上（ensureOrigin），
 * 之后该 origin 内任意 URL 都可 fetch。不同 origin 各需一次导航，与原实现导航数持平，
 * 但省掉的是每页 2.5-3.5s 的渲染等待与成员详情的 N-1 次导航。
 */

import { logger } from '../util/log.js';
import { sameGoogleAccount } from '../util/gmail.js';

/** 附加 hl=en 保证 SSR 文案确定性（代理出口在日/德/台等地时避免本地化文案漏判） */
export function withHlEn(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has('hl')) u.searchParams.set('hl', 'en');
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** 确保 page 落在 url 所在 origin（不同源则廉价导航一次，domcontentloaded 即可） */
async function ensureOrigin(page, url) {
  const origin = new URL(url).origin;
  if ((page.url() || '').startsWith(origin)) return true;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  return (page.url() || '').startsWith(origin);
}

/**
 * 同源 fetch 一个 HTML 页，返回 { finalUrl, lines, anchors, html }。
 * 文本提取：块级标签换新行 → textContent，逼近渲染 innerText 的行结构。
 * 非 200/非 HTML/跨源被拦 → null。
 */
export async function fetchParsed(page, url) {
  if (!(await ensureOrigin(page, url))) return null;
  return page.evaluate(async (u) => {
    try {
      const resp = await fetch(u, { credentials: 'include', redirect: 'follow' });
      if (!resp.ok) return { error: `http ${resp.status}`, finalUrl: resp.url };
      const html = await resp.text();
      // SSR 容量侦察：SPA 空壳页（无实质文本）会在调用方特征判读时自然落空
      const linified = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<(br|\/div|\/p|\/li|\/tr|\/h[1-6]|\/section|\/article|\/ul|\/ol|\/table|\/span)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '');
      const lines = linified.split('\n').map((l) => l.trim()).filter(Boolean);
      return { finalUrl: resp.url, lines, html, htmlLen: html.length };
    } catch (e) {
      return { error: String(e).slice(0, 100) };
    }
  }, url).catch(() => null);
}

/** Node 侧锚点提取：正则扫 raw html，免 DOMParser（Node 可测，语义等价）。
 *  返回 [{href, text, lines}]——text 为锚内纯文本，lines 保留块级换行便于分离名字与角色行。 */
export function extractAnchors(html) {
  const out = [];
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html || ''))) {
    const lines = m[2]
      .replace(/<(br|\/div|\/p|\/li|\/span)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({ href: m[1], text, lines });
  }
  return out;
}

/** 并发 fetch 多个同源 URL（成员邮箱富化用）。单点失败不影响其他。 */
export async function fetchMany(page, urls, { concurrency = 4 } = {}) {
  const out = [];
  for (let i = 0; i < urls.length; i += concurrency) {
    const batch = await Promise.all(urls.slice(i, i + concurrency).map((u) => fetchParsed(page, u)));
    out.push(...batch);
  }
  return out;
}

/* ———————— 家庭组侦察协议版 ———————— */

/**
 * 协议版 probeFamily。数据充分返回与 DOM 版同形的结果；特征不足返回 null（回落）。
 * 行语义与 DOM 版完全一致：Member/成员 行上一行=名字；manager=Family manager 行。
 */
export async function probeFamilyProto(page, detailsUrl, { accountEmail = '' } = {}) {
  const targetUrl = withHlEn(detailsUrl || 'https://myaccount.google.com/family/details');
  const r = await fetchParsed(page, targetUrl);
  if (!r || r.error || !Array.isArray(r.lines)) return null;
  if (/accounts\.google\.com/.test(r.finalUrl || '')) {
    return { state: 'not_logged_in', detail: '被重定向到登录页', members: [], memberRefs: [], checkedAt: Date.now(), proto: true };
  }
  const lines = r.lines;
  const memberIdx = [];
  lines.forEach((l, i) => { if (/^(Member|成员)$/i.test(l)) memberIdx.push(i); });
  const isManager = lines.some((l) => /family manager|家庭管理员|家庭组管理员/i.test(l));
  const hasCreate = lines.some((l) => /create family|创建家庭|get started/i.test(l));

  if (!isManager && !hasCreate && !memberIdx.length) return null; // 特征全无 = SSR 空壳，回落 DOM

  // myaccount.google.com 的 SSR HTML 带 <base href="https://myaccount.google.com/">（或 /u/0/），
  // 锚点写的是相对根的 "family/member/g/<id>"；若直接对 /family/details 做 new URL 会拼出 /family/family/！
  const rawBase = r.finalUrl || targetUrl;
  const baseTag = /<base\b[^>]*href="([^"]+)"/i.exec(r.html || '')?.[1] || '';
  const baseUrl = baseTag ? new URL(baseTag, rawBase).href : new URL('/', rawBase).href;
  const anchors = extractAnchors(r.html);
  const out = { state: 'unknown', memberCount: null, capacity: 6, full: false, members: [], detail: '', url: r.finalUrl, checkedAt: Date.now(), proto: true };
  if (isManager) {
    out.state = 'manager';
    out.memberCount = memberIdx.length || null;
    out.full = (out.memberCount || 0) + 1 >= 6;
    out.members = memberIdx.map((i) => lines[i - 1]).filter((n) => n && !/^(Member|成员)$/i.test(n)).slice(0, 10);
    // memberRefs：真实 SSR 中 href 为相对路径 "family/member/g/<id>"，且首条常为管理员本人（Family manager），
    // 必须剔除管理员并将相对 href 解析为完整 URL，否则后续 fetchMany -> new URL(href) 会抛 Invalid URL！
    const seenHref = new Set();
    out.memberRefs = anchors
      .filter((a) => /family\/member\/g\//.test(a.href) || /family\/member\//.test(a.href))
      .map((a) => {
        if (/family manager|家庭管理员|家庭组管理员/i.test(a.text || '')) return null;
        if (/\/family\/member\/i\//.test(a.href)) return null; // 待接受邀请不计入正式成员
        let absHref = '';
        try {
          absHref = new URL(a.href, baseUrl).href.split('?')[0];
        } catch {
          return null;
        }
        if (!absHref || seenHref.has(absHref)) return null;
        const aLines = Array.isArray(a.lines) ? a.lines : [];
        const roleIdx = aLines.findIndex((x) => /^(Member|成员)$/i.test(x));
        let name = '';
        if (roleIdx >= 0) {
          name = aLines[roleIdx - 1] || aLines[0] || '';
        } else {
          const stripped = String(a.text || '').replace(/\s+(Member|成员)$/i, '').trim();
          if (!/\b(Member|成员)\b/i.test(a.text || '') && aLines.length > 1) return null;
          name = stripped;
        }
        seenHref.add(absHref);
        return { name, href: absHref };
      })
      .filter(Boolean)
      .slice(0, 10);

    // 邮箱富化并行化（协议层最大单笔收益：N×4s 顺序导航 → 一轮并发 fetch）
    if (out.memberRefs.length) {
      const detailPages = await fetchMany(page, out.memberRefs.slice(0, 6).map((x) => withHlEn(x.href)));
      detailPages.forEach((d, i) => {
        if (!d || !Array.isArray(d.lines)) return;
        const joined = d.lines.join('\n');
        const allEmails = (joined.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((e) => e.toLowerCase());
        const picked = allEmails.find((em) => !accountEmail || !sameGoogleAccount(em, accountEmail));
        if (picked) out.memberRefs[i].email = picked;
      });
    }
    // Google One / AI 套餐家庭共享态（真实母号 SSR 校准）：
    //   开 = 锚点 href 含 stopgoogleonesharing（"family/stopgoogleonesharing" / "Stop sharing"）
    //        或正文含 "This plan is being shared" / "being shared with your family" / "正在与家人共享"
    //   注意不能用泛化的 /googleonesharing/（以免误伤 startgoogleonesharing），也不能单看 YouTube 的 "Shared with your family"
    const hasStopHref = anchors.some((a) => /stopgoogleonesharing/i.test(a.href));
    const hasStopText = anchors.some((a) => /^stop sharing$|^停止共享$/i.test(a.text || ''));
    const hasSharedCopy = lines.some((l) =>
      /this plan is being shared|being shared with your family|正在与家人共享|正在与家庭成员共享|套餐正在与家人共享/i.test(l)
    );
    const shared = hasStopHref || hasSharedCopy || hasStopText;
    out.sharing = shared ? 'on' : 'off';
    out.detail = `家庭管理员，成员 ${out.memberCount ?? '?'}/5${out.full ? '（已满员）' : ''}${shared ? '，共享已开' : ''}`;
  } else if (hasCreate) {
    out.state = 'no_family';
    out.detail = '未加入/未创建家庭组';
  } else {
    out.state = 'member_of_other';
    out.memberCount = memberIdx.length;
    out.detail = '是别人家庭组的成员（不是管理员）';
  }
  return out;
}

/* ———————— 付款资料侦察协议版 ———————— */

export async function probePaymentsProto(page, settingsUrl) {
  const r = await fetchParsed(page, settingsUrl);
  if (!r || r.error) return null;
  const out = { state: 'unknown', detail: '', url: r.finalUrl, checkedAt: Date.now(), proto: true };
  if (/accounts\.google\.com/.test(r.finalUrl || '')) {
    out.state = 'not_logged_in';
    out.detail = '被重定向到登录页';
    return out;
  }
  // URL 信号优先（与 DOM 版同一实证校准）
  if (/\/home\/signup/.test(r.finalUrl || '')) {
    out.state = 'closed_or_none';
    out.detail = '无付款资料（跳转注册页，从未开通或已关闭）';
    return out;
  }
  const hasClose = (r.lines || []).some((l) => /close payments profile|关闭支付资料|关闭付款资料/i.test(l));
  if (!(r.lines || []).length) return null; // 空壳 → 回落
  if (hasClose) {
    out.state = 'open';
    out.detail = '付款资料开启中（存在「关闭支付资料」入口）';
  } else {
    out.state = 'closed_or_none';
    out.detail = '未发现付款资料（已关闭或从未开通）';
  }
  return out;
}

/* ———————— 订阅侦察协议版 ———————— */

const SUB_RENEW_LINE = /^(renews?|expires?|cancels?|ends?)\b|^续订|^到期|^取消/i;

export async function probeSubscriptionProto(page) {
  const out = { state: 'unknown', items: [], evidence: [], detail: '', url: '', checkedAt: Date.now(), proto: true };
  // 源1：myaccount subscriptions
  const r1 = await fetchParsed(page, 'https://myaccount.google.com/subscriptions?hl=en');
  if (!r1 || r1.error) return null;
  out.url = r1.finalUrl;
  if (/accounts\.google\.com/.test(r1.finalUrl || '')) {
    out.state = 'not_logged_in';
    out.detail = '被重定向到登录页';
    return out;
  }
  const lines = r1.lines || [];
  lines.forEach((l, i) => {
    if (!SUB_RENEW_LINE.test(l) || l.length > 120) return;
    const type = lines[i - 1] && lines[i - 1].length < 60 ? lines[i - 1] : '';
    const name = lines[i - 2] && lines[i - 2].length < 80 ? lines[i - 2] : type;
    if (!name || SUB_RENEW_LINE.test(name)) return;
    out.items.push({ name, note: type !== name ? type : '', renew: l, source: 'subscriptions' });
  });
  out.evidence = lines.filter((l) => SUB_RENEW_LINE.test(l)).slice(0, 6);

  // 源2：one.google.com（跨 origin——ensureOrigin 自动廉价导航）
  const r2 = await fetchParsed(page, 'https://one.google.com/home?hl=en');
  if (r2 && !r2.error && !/accounts\.google\.com/.test(r2.finalUrl || '')) {
    const oneLines = r2.lines || [];
    const cpIdx = oneLines.findIndex((l) => /^current plan$|^当前套餐|^当前方案/i.test(l));
    if (cpIdx >= 0) {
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

  // 两源皆无特征且源1 行数过少 = SSR 空壳嫌疑 → 回落
  if (!out.items.length && lines.length < 8) return null;
  if (out.items.length) {
    out.state = 'active';
    out.detail = `${out.items.length} 项订阅，${out.items.filter((x) => x.renew).length} 项抓到续费日期`;
  } else {
    out.state = 'none';
    out.detail = '两个来源都未发现订阅';
  }
  return out;
}

export default { fetchParsed, fetchMany, probeFamilyProto, probePaymentsProto, probeSubscriptionProto };
