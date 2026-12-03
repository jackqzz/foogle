// Read-only proof for ONE account in a shared browser. Cookies, a requested
// authuser, the account chooser and arbitrary body text are not identity proof.
const details = {
  signed_out: '账号页转到登录入口，未确认目标会话',
  verification: '账号页要求验证身份，请由账号持有人在官方页面确认',
  different_account: '页面当前账号不是目标邮箱，未确认目标会话',
  no_identity: '未读到可信的当前账号标识，请稍后点「核对」',
  unavailable: '独立核对标签不可用或加载超时，请稍后点「核对」',
  wrong_container: '子号容器不匹配或归属已改变，未操作共享窗口'
};
export function unconfirmedSession(reason) {
  return { ok: false, state: 'session_unconfirmed', reason, detail: details[reason] };
}

// Runs inside the top-level account page. The exact origin and the visible
// account control are checked in the same DOM read as the slot, never from an
// address copied out of a query, footer, recovery email or account chooser.
function activeAccountMarker(expected) {
  if (location.origin !== 'https://myaccount.google.com') return false;
  /* Gmail 点号规范化内联版（playwright 序列化页面函数无法闭包引用 src/util/gmail.js——
     两边逻辑必须一致：gmail 域去点去加号、googlemail→gmail；expected 在 Node 侧已规范化） */
  const canon = (raw) => {
    const s2 = String(raw || '').trim().toLowerCase();
    const at = s2.lastIndexOf('@');
    if (at <= 0) return s2;
    let local = s2.slice(0, at);
    let domain = s2.slice(at + 1);
    if (domain === 'googlemail.com') domain = 'gmail.com';
    if (domain !== 'gmail.com') return `${local}@${domain}`;
    const plus = local.indexOf('+');
    if (plus >= 0) local = local.slice(0, plus);
    return `${local.replace(/\./g, '')}@${domain}`;
  };
  const found = new Set();
  for (const el of document.querySelectorAll('a[role="button"][aria-label*="@"][href]')) {
    if (!el.closest('header, [role="banner"], #gb') || !el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') continue;
    const link = new URL(el.href, location.href);
    if (link.origin !== 'https://accounts.google.com' || link.pathname !== '/SignOutOptions') continue;
    const emails = (el.getAttribute('aria-label') || '').match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
    for (const email of emails) found.add(canon(email));
  }
  if (!found.size) return false; // wait for the authenticated header to render
  if (found.size !== 1 || !found.has(expected)) return { matches: false };
  const slot = /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1];
  /* 根路径无 /u/N/ 前缀 = 默认号 u/0——multi-signin 语义里 myaccount 根路径就是 0 号槽
     （2026-12-03 实证：markworth 居 u/0，authuser=email 导航落地 pathname="/"，
     slot 提取 null 被误判"不在容器"白走补登） */
  if (slot === undefined) return { matches: true, authuser: 0 };
  return { matches: true, authuser: Number.isSafeInteger(+slot) ? +slot : null };
}

import { canonGoogleEmail } from '../util/gmail.js';

export async function verifyContainerAccount(context, email) {
  /* 规范化后再进页面函数：Google 头部展示注册规范形态（常带点），
     导入文本常不带点——裸比对会把同号误判「不在容器」（naoki19730528 实证） */
  const expected = canonGoogleEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(expected)) return unconfirmedSession('no_identity');
  let page;
  try {
    page = await context.newPage(); // no fallback to the operator's tab
    /* 无扫描预检（逐槽串门会在死号/封禁号上留活动痕迹，连坐实证——已废除名单扫描）。
       ?authuser=<email> 在会话活着时准确路由到目标槽；无会话时回落默认槽——
       用 header marker 复核区分：读到目标=在线；读到别人=回落（无会话，该走登录）。 */
    const destination = new URL('https://myaccount.google.com/');
    destination.searchParams.set('authuser', expected);
    await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const landing0 = new URL(page.url());
    if (landing0.origin === 'https://accounts.google.com') {
      const plainSignin = /^(?:\/(?:v\d+\/)?signin(?:\/v\d+)?\/identifier|\/ServiceLogin|\/AccountChooser)\/?$/i.test(landing0.pathname);
      if (plainSignin) return unconfirmedSession('signed_out');
      /* 人机墙甄别（用户规则 2026-12-03）：recaptcha 挑战路径是确定性判据；
         其余验证墙用复合判据——「Verify it's you/验证是您本人」+ 无可见密码框 + 已渲染。
         与 login.js classify 同规则两处独立实现：此处是 scanless 取证层，
         判 captcha 后 doLogin 走死号档案而不是笼统「待核对」（hadija/samia 实证）。

         墙归属判别（2026-12-04 ngongochan 实证）：目标无会话时 authuser 回落默认槽，
         默认槽若挂着别人（如前账号人机墙被吊销会话后）的重验证墙，墙文本同样是
         「Verify it's you」——但墙不是目标的！v3 重验证墙为当前会话渲染账号 tile，
         可见 [data-profile-identifier] 的文本就是归属邮箱（zombocoe 墙实证）。
           · 归属=别人 → 目标只是无会话，按 signed_out 走登录，绝不连坐判死
           · 归属=本号 → 真是目标的人机墙，captcha
           · 归属读不出 → 宁可待核对不误杀（渲染完成的重验证墙上该元素稳定存在，
             读不到更可能是非账号特定的拦截页） */
      const isRecapPath = /\/challenge\/recaptcha/.test(landing0.pathname);
      for (let i = 0; i < 4; i++) {
        /* 探测本身失败（页面死/导航中/evaluate 不可用）= 证据不足，
           立即按普通验证页处理——不空转重试（坏页 1.2s 内不会自愈） */
        const wall = await Promise.resolve().then(() => page.evaluate(() => {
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
            } catch { return false; }
          };
          const anyVisible = (sel) => [...document.querySelectorAll(sel)].some((el) => isVisible(el));
          const text = (document.body?.innerText || '').toLowerCase();
          const verifyYou = /verify it['’]s you|验证是您本人|确认是您本人/.test(text);
          const noPassword = !anyVisible('input[type="password"]');
          const rendered = anyVisible('input') || anyVisible('button') || anyVisible('[role="button"]') || anyVisible('iframe') || anyVisible('a[href]');
          let owner = '';
          for (const el of document.querySelectorAll('[data-profile-identifier], [data-identifier]')) {
            if (!isVisible(el)) continue;
            const t = (el.textContent || '').trim();
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) { owner = t; break; }
          }
          return { verifyYou, noPassword, rendered, owner };
        })).catch(() => null);
        if (!wall) break; // 探测失败 = 证据不足
        const isWall = wall.rendered && (isRecapPath || (wall.verifyYou && wall.noPassword));
        if (isWall) {
          const ownerCanon = wall.owner ? canonGoogleEmail(wall.owner) : '';
          if (ownerCanon && ownerCanon !== expected) {
            return { ok: false, state: 'session_unconfirmed', reason: 'signed_out', detail: `验证墙归属 ${wall.owner}（非本号连坐墙），目标无会话按未登录处理` };
          }
          if (ownerCanon === expected) {
            return { ok: false, state: 'captcha', reason: 'captcha', detail: '命中人机验证墙（归属已核对为本号，scanless 取证）' };
          }
          break; // 墙真实但归属读不出——不连坐不误杀，按普通验证页待核对
        }
        if (wall.rendered) break; // 渲染完成但不构成墙 = 普通验证页
        await new Promise((r) => setTimeout(r, 1200));
      }
      return unconfirmedSession('verification');
    }
    /* 全员签出的容器：myaccount 被服务端重定向到营销落地页 www.google.com/account/about/。
       这是 signed_out 的另一种面孔（不是"读不到标识"）——判 no_identity 会让 doLogin
       放弃补登，整个容器的子号陷入"不登录所以签出、签出所以不登录"的死锁（zombocoe 实证）。
       注意必须在 no_identity 兜底之前判，且 origin 精确匹配 www.google.com */
    if (landing0.origin === 'https://www.google.com' && /^\/account\/about/.test(landing0.pathname)) return unconfirmedSession('signed_out');
    if (landing0.origin !== 'https://myaccount.google.com') return unconfirmedSession('no_identity');
    const handle0 = await page.waitForFunction(activeAccountMarker, expected, { timeout: 5000, polling: 150 });
    let m0;
    try { m0 = await handle0.jsonValue(); } finally { await handle0.dispose(); }
    if (!m0?.matches) return unconfirmedSession('signed_out'); // 回落默认槽=无活会话，该登录（不是别人在线）
    return { ok: true, state: 'logged_in', email: expected, authuser: m0.authuser, detail: '已在容器账号页核对目标邮箱' };
  } catch {
    return unconfirmedSession('unavailable');
  } finally {
    if (page) await page.close().catch(() => {});
  }
}
