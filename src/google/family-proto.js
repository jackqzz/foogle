/**
 * 家庭邀请协议直发（2026-12-03，逆向自 gemini-main/core/family_proto.py 的活包抓包）。
 * UI 驱动发邀请反复死在按钮/重验证门上——协议层一发命中，且不需要 rapt。
 *
 * RPC: POST myaccount.google.com/_/AccountSettingsUi/data/batchexecute?rpcids=xN05r
 * 载荷内层: [[null,null,["v2",18,null,["googleaccount"]]],[[null,[email],null,3,...,1,email]]]
 * 令牌: at(SNlM0e)/f.sid(FdrFJe)/bl(cfb2h) 从 family/details 页 HTML 提取。
 * 全部在母号窗的 myaccount 同源上下文里 fetch——cookie/代理/指纹零处理。
 */
export async function inviteViaRpc(page, email, { authuser = 0, log = () => {} } = {}) {
  return page.evaluate(async ({ email, authuser }) => {
    const base = 'https://myaccount.google.com';
    const gmailCanon = (e) => {
      const [local = '', domain = ''] = String(e || '').trim().toLowerCase().split('@');
      const canonLocal = (domain === 'gmail.com' || domain === 'googlemail.com') ? local.replace(/\./g, '').replace(/\+.*$/, '') : local.replace(/\+.*$/, '');
      return canonLocal + '@' + (domain === 'googlemail.com' ? 'gmail.com' : domain);
    };
    const fetchDetails = () => fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' }).then((r) => r.text());
    /* 邀请条目复核：details SSR 里 kind=i 的锚点，显示名=被邀请人邮箱（未入组无 profile 名） */
    const scanInvitationFor = (html, target) => {
      const pat = /href="family\/member\/i\/(-?\d+)"[^>]*>([\s\S]{1,600}?)<\/a>/g;
      let m;
      while ((m = pat.exec(html))) {
        const text = m[2].replace(/<[^>]+>/g, '\n');
        const emails = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
        if (emails.some((em) => gmailCanon(em) === gmailCanon(target))) return { found: true, id: m[1] };
      }
      return { found: false };
    };

    const html = await fetchDetails();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { ok: false, error: '无 at 令牌（会话死/未登录）', detail: html.slice(0, 100) };
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], [[null, [email], null, 3, null, null, null, null, null, 1, email]]];
    const outer = [[['xN05r', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'xN05r', 'source-path': '/family/invitemembers',
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];

    /* 200 ≠ 成功（2026-12-05 jcjhgb5664 实证）：失败也是 200+wrb.fr 非空载荷，
       内层 per-email 结果码形如 [null,null,[["email",[39]]]]——[39]=服务端拒绝
       （冷却/上限类），邀请根本没产生。双重判定：载荷解码 + 事后 entries 复核为权威。 */
    let resultCode = '';
    try {
      const wm = text.match(/"wrb\.fr","xN05r","((?:[^"\\]|\\.)*)"/);
      if (wm) {
        const payload = JSON.parse(JSON.parse(`"${wm[1]}"`));
        const rows = Array.isArray(payload?.[2]) ? payload[2] : [];
        for (const row of rows) {
          if (Array.isArray(row) && typeof row[0] === 'string' && gmailCanon(row[0]) === gmailCanon(email)) {
            const codes = Array.isArray(row[1]) ? row[1].filter((x) => typeof x === 'number') : [];
            if (codes.length) resultCode = String(codes[0]);
          }
        }
      }
    } catch { /* 解码失败不致命——复核扫描才是权威 */ }

    /* 权威复核：邀请真产生 = details 出现该邮箱的 kind=i 锚点。
       服务端传播有延迟，短轮询 3 拍（0.9s/1.8s/2.7s） */
    let verified = false;
    let inviteId = '';
    for (const wait of [900, 900, 900]) {
      await new Promise((res) => setTimeout(res, wait));
      try {
        const scan = scanInvitationFor(await fetchDetails(), email);
        if (scan.found) { verified = true; inviteId = scan.id; break; }
      } catch { /* 单拍失败继续 */ }
    }

    if (verified) {
      return { ok: true, status: r.status, verified: true, inviteId, snippet: text.slice(0, 160) };
    }
    /* 未复核出邀请 = 失败——有结果码报结果码，没有给通用原因 */
    const reason = errCode
      ? `RPC errCode=${errCode}`
      : resultCode
        ? `服务端拒绝码=${resultCode}（邀请冷却/上限类限制，200 也是失败）`
        : r.status !== 200
          ? `HTTP ${r.status}`
          : '邀请未生效（复核扫描无邀请条目，疑似冷却/限制）';
    return { ok: false, status: r.status, errCode, resultCode, rejected: true, error: reason, snippet: text.slice(0, 200) };
  }, { email, authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 120) }));
}

/** 从 family/details HTML 解析成员+待处理邀请（逆向对齐 family_proto.py parse_members）。
 * 返回 [{kind:'member'|'invitation', id, name, email, role}] */
export async function listFamilyEntries(page, { authuser = 0 } = {}) {
  return page.evaluate(async ({ authuser }) => {
    const html = await (await fetch(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
    const hasAuth = /"SNlM0e":"[^"]+"/.test(html);
    const out = [];
    const pat = /href="family\/member\/([gi])\/(-?\d+)"[^>]*>[\s\S]*?class="IlKlLe">([^<]{1,80})<\/div><div class="ImPZoc">([^<]{1,80})<\/div>/g;
    const seen = new Set();
    let m;
    while ((m = pat.exec(html))) {
      const key = m[1] + m[2];
      if (seen.has(key)) continue;
      seen.add(key);
      const name = m[3].trim();
      out.push({ kind: m[1] === 'g' ? 'member' : 'invitation', id: m[2], name, email: name.includes('@') ? name : '', role: m[4].trim() });
    }
    // 兜底：若 Google 混淆类名变动，仍按锚点结构提取成员与待处理邀请
    const fallbackPat = /href="family\/member\/([gi])\/(-?\d+)"[^>]*>([\s\S]{1,600}?)<\/a>/g;
    while ((m = fallbackPat.exec(html))) {
      const key = m[1] + m[2];
      if (seen.has(key)) continue;
      seen.add(key);
      const parts = m[3].replace(/<[^>]+>/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
      const name = parts[0] || '';
      const emailFound = parts.find((p) => p.includes('@')) || (name.includes('@') ? name : '');
      out.push({ kind: m[1] === 'g' ? 'member' : 'invitation', id: m[2], name, email: emailFound, role: parts[1] || '' });
    }
    return { entries: out, hasAuth, htmlLen: html.length };
  }, { authuser }).catch((e) => ({ entries: [], hasAuth: false, error: String(e.message || e).slice(0, 100) }));
}

/** 协议提取指定成员详情页中的邮箱集合（同源 fetch SSR HTML，不切换浏览器当前页、不触发 TrustedTypes）。
 * 返回 { [memberId]: string[] } */
export async function probeMemberEmailsRpc(page, memberIds = [], { authuser = 0 } = {}) {
  /* 渲染化重写（2026-12-05 zeolrgqdxuaq 错配案结案）：旧 SSR fetch+全文正则方案从原理上就是死的——
     成员页 SSR HTML 里主人邮箱压根不存在（主体数据 JS 异步渲染，实证 gabouerfritz 邮箱只在
     99-100% 位置出现），全文正则抓到的是尾部**账号切换器弹层**里容器全部登录账号，
     与家庭成员毫无关系；每个成员页返回同一串邮箱，entries.find() 必撞第一个条目（母号自己），
     于是 memberId 错配成母号 ID → Csu7b 移除管理员 errCode=7 → UI 打开母号页无 Remove 按钮。
     正确提取只有渲染化：成员页主体 [role=main] 里**唯一可见**的叶子邮箱就是主人
     （zeolrgqdxuaq 实证：可见邮箱仅它自己一个；切换器弹层邮箱全部不可见，天然排除）。
     代价：逐页导航 ~3s/成员——只在其他解析路径全 miss 时才被调用，可接受。
     注意：此函数会改变 page 的导航位置（调用方后续步骤都自带导航，无影响）。 */
  if (!Array.isArray(memberIds) || !memberIds.length) return {};
  const out = {};
  for (const id of memberIds.map(String)) {
    try {
      await page.goto(`https://myaccount.google.com/u/${authuser}/family/member/g/${id}?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2800);
      const emails = await page.evaluate(() => {
        const vis = (e) => {
          try {
            if (!e || !e.getClientRects().length) return false;
            const s = getComputedStyle(e);
            return s.display !== 'none' && s.visibility !== 'hidden';
          } catch { return false; }
        };
        const main = document.querySelector('[role="main"]') || document.body;
        const found = [];
        main.querySelectorAll('p,div,span,h1,h2').forEach((el) => {
          const t = (el.textContent || '').trim();
          if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(t) && el.children.length === 0 && vis(el)) found.push(t.toLowerCase());
        });
        return [...new Set(found)];
      }).catch(() => []);
      out[id] = emails;
    } catch {
      out[id] = [];
    }
  }
  return out;
}

/** 取消待处理邀请。rpcids=fijTGe，免 rapt（同邀请协议族）。 */
export async function cancelInvitationRpc(page, invitationId, { authuser = 0 } = {}) {
  return page.evaluate(async ({ invitationId, authuser }) => {
    const base = 'https://myaccount.google.com';
    const html = await (await fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { ok: false, error: '无 at 令牌' };
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], String(invitationId)];
    const outer = [[['fijTGe', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'fijTGe', 'source-path': `/family/member/i/${invitationId}`,
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    return { ok: r.status === 200 && !errCode, status: r.status, errCode, snippet: text.slice(0, 180) };
  }, { invitationId, authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 100) }));
}

/** 移除家庭成员。rpcids=Csu7b（2026-12-03 现场抓包逆向：UI 确认页点击"Remove"时 firing 的真实 mutation，
 * naoki19730528 家庭实证——nynpwsqimyz 走 UI 录链、kutvjtcqvwzn4 裸发协议复核服务端真消失）。
 * inner payload: [[null,null,["v2",18,null,["googleaccount"]]],"<memberId>"]
 * memberId = family/member/g/<id> 里的数字（listFamilyEntries 的 entries[].id 或 href 末段）。
 * rapt 说明：抓包 URL 带 rapt 参数（UI 重验证门的产物），但**裸发实测成功**——
 * 新鲜登录态本身即强认证，服务端不强制 rapt；万一账号态 stale 被拒（无成功载荷），
 * 调用方回落 UI 流程（那边自动过密码+TOTP 重验证门）。 */
export async function removeMemberRpc(page, memberId, { authuser = 0 } = {}) {
  return page.evaluate(async ({ memberId, authuser }) => {
    const base = 'https://myaccount.google.com';
    const html = await (await fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { ok: false, error: '无 at 令牌（会话死/未登录）' };
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], String(memberId)];
    const outer = [[['Csu7b', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'Csu7b', 'source-path': `/family/remove/g/${memberId}`,
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    /* 成功载荷形状："wrb.fr","Csu7b","[[["AKctkz...==",300]]]"——必须见到 wrb.fr 非 null 载荷 */
    const hasResult = /"wrb\.fr","Csu7b","[^n]/.test(text);
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    return { ok: r.status === 200 && !errCode && hasResult, status: r.status, errCode, snippet: text.slice(0, 200) };
  }, { memberId: String(memberId), authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 100) }));
}

/** 子号侧：接受家庭邀请。rpcids=SZ903d（2026-12-03 现场抓包逆向，gabouerfritz 实证进组）。
 * 链路（两段都实证过）：
 *   1. pendinginvitations 服务端 HTML 里有邀请卡片，Join href 指向
 *      families.google.com/join/promo/t/<promoToken>——**整串 HTML 实体编码**（&#47;=/ &#45;=- &#61;==），
 *      必须先实体解码再提取，这是第一版"无 token"假阴性的根因
 *   2. promo 跳转用**真实浏览器导航**（跨域 fetch 会被 CORS 挡；且导航流量形状与真人点击一致、
 *      窗口里可见）——重定向链终态是 myaccount family/join/t/<token> 确认页
 *   3. 确认页同源上下文注入 SZ903d，一次到位，免 rapt
 * 调用方只需保证 page 在容器/本会话里；函数内部自导航。 */
export async function acceptInvitationRpc(page, { authuser = 0, navigate = true } = {}) {
  const decode = (h) => h
    .replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=')
    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const u = 'https://myaccount.google.com/u/' + authuser;

  // 1) 注入提取：令牌 + promo join 链接（同源 myaccount 上下文）
  if (!page.url().includes('myaccount.google.com')) {
    await page.goto(`${u}/family/pendinginvitations?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }
  const step1 = await page.evaluate(async ({ authuser }) => {
    const decodeIn = (h) => h
      .replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=')
      .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const u = 'https://myaccount.google.com/u/' + authuser;
    const html0 = await (await fetch(`${u}/family/pendinginvitations?hl=en`, { credentials: 'include' })).text();
    const html = decodeIn(html0);
    const at = html0.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html0.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html0.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { error: '无 at 令牌（会话死/未登录）', state: 'unknown' };
    const promoM = html.match(/families\.google\.com\/join\/promo\/t\/([A-Za-z0-9_-]+)/);
    if (!promoM) {
      const dh = decodeIn(await (await fetch(`${u}/family/details?hl=en`, { credentials: 'include' })).text());
      if ((dh.match(/family\/member\/g\//g) || []).length >= 2) {
        return { ok: true, state: 'joined', detail: '已在家庭组（details 页有成员锚点）' };
      }
      return { ok: false, state: 'no_invite', error: 'pendinginvitations 无 promo join 链接' };
    }
    return { promoToken: promoM[1], at, fSid, bl };
  }, { authuser }).catch((e) => ({ ok: false, state: 'unknown', error: String(e.message || e).slice(0, 100) }));
  if (!step1.promoToken) return step1;

  // 2) promo 真实导航：重定向链终态 = myaccount join 确认页，token 在 URL 里
  const promoUrl = `https://families.google.com/join/promo/t/${step1.promoToken}?hl=en&authuser=${authuser}`;
  if (navigate) {
    await page.goto(promoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2500);
  }
  const urlM = page.url().match(/family\/join\/t\/([A-Za-z0-9_-]+)/);
  const token = urlM?.[1] || step1.promoToken;

  // 3) 确认页同源注入 SZ903d（抓包实证形状，原样复刻）
  const step3 = await page.evaluate(async ({ authuser, token, at, fSid, bl }) => {
    const decodeIn = (h) => h
      .replace(/&#47;/g, '/').replace(/&#45;/g, '-').replace(/&#61;/g, '=')
      .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const u = 'https://myaccount.google.com/u/' + authuser;
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], null, null, null, token];
    const outer = [[['SZ903d', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'SZ903d', 'source-path': `/u/${authuser}/family/join/t/${token}`,
      'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '1'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${u}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    if (r.status !== 200 || errCode) return { ok: false, state: 'unknown', error: `RPC ${r.status} err=${errCode || '-'}`, snippet: text.slice(0, 200) };
    // 复核：promo 链接消失 = 真进组
    await new Promise((res) => setTimeout(res, 1500));
    const re = decodeIn(await (await fetch(`${u}/family/pendinginvitations?hl=en`, { credentials: 'include' })).text());
    const stillThere = /families\.google\.com\/join\/promo/.test(re);
    return { ok: !stillThere, state: stillThere ? 'unknown' : 'joined', detail: stillThere ? 'RPC 200 但邀请仍在（未生效？）' : '已加入家庭组' };
  }, { authuser, token, at: step1.at, fSid: step1.fSid, bl: step1.bl }).catch((e) => ({ ok: false, state: 'unknown', error: String(e.message || e).slice(0, 100) }));
  return { ...step3, token, promoToken: step1.promoToken };
}
