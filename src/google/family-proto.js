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
  /* A. 同源 fetch 发 xN05r + 响应解码（不判成败，权威留给渲染态复核） */
  const send = await page.evaluate(async ({ email, authuser }) => {
    const base = 'https://myaccount.google.com';
    const gmailCanon = (e) => {
      const [local = '', domain = ''] = String(e || '').trim().toLowerCase().split('@');
      const canonLocal = (domain === 'gmail.com' || domain === 'googlemail.com') ? local.replace(/\./g, '').replace(/\+.*$/, '') : local.replace(/\+.*$/, '');
      return canonLocal + '@' + (domain === 'googlemail.com' ? 'gmail.com' : domain);
    };
    const html = await (await fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { ok: false, error: '无 at 令牌（会话死/未登录）', detail: html.slice(0, 100) };
    const fire = async (rpcid, innerPayload, sourcePath) => {
      const outer = [[[rpcid, JSON.stringify(innerPayload), null, 'generic']]];
      const qs = new URLSearchParams({
        rpcids: rpcid, 'source-path': sourcePath,
        'f.sid': fSid || '', bl: bl || '', hl: 'en', 'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
      });
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
      return fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
      });
    };
    /* B3vhdd 预热必打（2026-12-12 dwedssd4 结案）：UI 进 invitemembers 页先打它在服务端
       登记邀请会话，冷发 xN05r 被码 6 一刀切拒（去重/限流只是子情形）。
       预热后同载荷返回真邀请记录——对照实验实证。 */
    await fire('B3vhdd', [[null, null, ['v2', 18, null, ['googleaccount']]]], `/u/${authuser}/family/invitemembers`);
    await new Promise((r) => setTimeout(r, 1200));
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], [[null, [email], null, 3, null, null, null, null, null, 1, email]]];
    const r = await fire('xN05r', inner, '/family/invitemembers');
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];

    /* 200 ≠ 成功（2026-12-05 jcjhgb5664 实证）：失败也是 200+wrb.fr 非空载荷，
       内层 per-email 结果码形如 [null,null,[["email",[39]]]]——[39]=服务端拒绝（冷却/上限类）。
       已知码位：39=拒绝 · 6=邀请前置状态不满足（12-12 结案：未打 B3vhdd 预热对任何邮箱
       一刀切码 6；真去重——重发已挂邀请的邮箱——也回同码，DOM 复核区分）。 */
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
    return { status: r.status, errCode, resultCode, snippet: text.slice(0, 200) };
  }, { email, authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 120) }));
  if (send.error || send.errCode) {
    return { ok: false, status: send.status, errCode: send.errCode, rejected: true, error: send.error || `RPC errCode=${send.errCode}`, snippet: send.snippet };
  }

  /* B. 权威复核 = **渲染态 DOM**，不是 SSR——邀请条目由客户端取数渲染，
     SSR HTML 时有时无纯属缓存彩票（12-11 fyv3827 实证：同刻 SSR 0 条 vs DOM 2 条，
     0.9s×3→23s 全窗口期 SSR 都可能没有 →「真发出」被误判「未生效」）。
     复核：details 页渲染后 a[href*="family/member/i/"] 锚点含目标邮箱。
     非 0 结果码只给短窗口（6=已邀请去重，条目本就在；39=真拒绝不会有条目）。 */
  const domScan = () => page.evaluate((target) => {
    const gmailCanon = (e) => {
      const [local = '', domain = ''] = String(e || '').trim().toLowerCase().split('@');
      const canonLocal = (domain === 'gmail.com' || domain === 'googlemail.com') ? local.replace(/\./g, '').replace(/\+.*$/, '') : local.replace(/\+.*$/, '');
      return canonLocal + '@' + (domain === 'googlemail.com' ? 'gmail.com' : domain);
    };
    for (const a of document.querySelectorAll('a[href*="family/member/"]')) {
      const m = (a.getAttribute('href') || '').match(/family\/member\/([gi])\/(-?\d+)/);
      if (!m) continue;
      const text = a.innerText || a.textContent || '';
      const emails = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
      if (emails.some((em) => gmailCanon(em) === gmailCanon(target))) {
        return { found: true, kind: m[1], id: m[2] };
      }
    }
    return { found: false };
  }, email).catch(() => ({ found: false }));

  const rejected = Boolean(send.resultCode && send.resultCode !== '0');
  const polls = rejected ? 2 : 8;
  for (let i = 0; i < polls; i++) {
    if (i === 0 || !page.url().includes('myaccount.google.com')) {
      await page.goto(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    }
    await page.waitForSelector('a[href*="family/member/"]', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const hit = await domScan();
    if (hit.found) {
      const note = send.resultCode === '6' ? '（已邀请去重）' : '';
      return { ok: true, status: send.status, verified: true, inviteId: hit.id, member: hit.kind === 'g', resultCode: send.resultCode, detail: `渲染态复核通过${note}`, snippet: send.snippet };
    }
    if (!rejected && i < polls - 1) await page.waitForTimeout(2500);
  }

  const reason = send.status !== 200
    ? `HTTP ${send.status}`
    : send.resultCode && send.resultCode !== '0'
      ? `服务端拒绝码=${send.resultCode}（邀请冷却/上限类限制，200 也是失败）`
      : '邀请未生效（渲染态复核 ~30s 无邀请条目，疑似冷却/限制）';
  return { ok: false, status: send.status, errCode: send.errCode, resultCode: send.resultCode, rejected: true, error: reason, snippet: send.snippet };
}

/** 解析 family/details 的成员+待处理邀请。**渲染态 DOM 版**（2026-12-11 重写）：
 * 旧 SSR fetch 版是彩票——邀请条目由客户端取数渲染进 DOM，SSR HTML 时有时无
 * （fyv3827 实证：同刻 SSR 0 条 i 锚点 vs 渲染 DOM 2 条），发送前 pending 检查
 * 和取消/移除名单都会被假阴性打穿。返回 [{kind:'member'|'invitation', id, name, email, role}] */
export async function listFamilyEntries(page, { authuser = 0 } = {}) {
  try {
    if (!page.url().includes('myaccount.google.com')) {
      await page.goto(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
    await page.waitForSelector('a[href*="family/member/"]', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(800);
    return await page.evaluate(() => {
      const out = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href*="family/member/"]')) {
        const m = (a.getAttribute('href') || '').match(/family\/member\/([gi])\/(-?\d+)/);
        if (!m || seen.has(m[1] + m[2])) continue;
        seen.add(m[1] + m[2]);
        /* 邮箱别要求整行匹配——innerText/textContent 行序随渲染变，按子串抓最稳 */
        const raw = `${a.innerText || ''} ${a.textContent || ''}`;
        const email = (raw.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i) || [''])[0];
        const lines = (a.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
        const name = email || lines[0] || '';
        const role = lines.find((l) => !l.includes('@') && l !== name) || '';
        out.push({ kind: m[1] === 'g' ? 'member' : 'invitation', id: m[2], name, email, role });
      }
      const html = document.documentElement.innerHTML;
      return { entries: out, hasAuth: /SNlM0e/.test(html) || out.length > 0, htmlLen: html.length };
    });
  } catch (e) {
    return { entries: [], hasAuth: false, error: String(e.message || e).slice(0, 100) };
  }
}

/** 逐成员详情页渲染态提取邮箱+显示名。返回 { [memberId]: {emails: string[], name: string} }。 */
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
      const info = await page.evaluate(() => {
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
        /* 显示名：[role=main] 首个可见标题（成员页 h1=该成员资料名）。详情列表页的
           成员行常抓不到名字（占位「Member」），真名只能从这里来。 */
        const visHead = [...main.querySelectorAll('h1,h2,[role="heading"]')]
          .map((el) => (el.innerText || el.textContent || '').trim())
          .find((t) => t && !t.includes('@') && t.length < 60);
        return { emails: [...new Set(found)], name: visHead || '' };
      }).catch(() => ({ emails: [], name: '' }));
      out[id] = info;
    } catch {
      out[id] = { emails: [], name: '' };
    }
  }
  return out;
}

/** 取消待处理邀请。rpcids=fijTGe，免 rapt（同邀请协议族）。
 * 同 2026-12-12 fyv3827 假成功坑：200 ≠ 生效——权威复核 = 渲染态 DOM 轮询
 * details 页 family/member/i/<id> 邀请锚点消失才算数。 */
export async function cancelInvitationRpc(page, invitationId, { authuser = 0 } = {}) {
  const send = await page.evaluate(async ({ invitationId, authuser }) => {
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
    const hasResult = /"wrb\.fr","fijTGe","[^n]/.test(text);
    return { ok: r.status === 200 && !errCode && hasResult, status: r.status, errCode, snippet: text.slice(0, 180) };
  }, { invitationId, authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 100) }));
  if (!send.ok) return send;

  const iid = String(invitationId);
  for (let i = 0; i < 5; i++) {
    if (i === 0 || !page.url().includes('myaccount.google.com')) {
      await page.goto(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    }
    await page.waitForSelector('a[href*="family/member/"]', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);
    /* 0 个成员锚点 = 名单未渲染（渲染彩票），不可作"已消失"证据 */
    const scan = await page.evaluate((id) => ({
      anchors: document.querySelectorAll('a[href*="family/member/"]').length,
      still: Boolean(document.querySelector(`a[href*="family/member/i/${id}"]`))
    }), iid).catch(() => ({ anchors: 0, still: true }));
    if (scan.anchors > 0 && !scan.still) return { ...send, ok: true, verified: true };
    if (i < 4) await page.waitForTimeout(2500);
  }
  return { ...send, ok: false, rejected: true, error: '取消邀请回执看似成功但邀请条目仍在（渲染态复核未消失）' };
}

/** 移除家庭成员。rpcids=Csu7b（2026-12-03 现场抓包逆向：UI 确认页点击"Remove"时 firing 的真实 mutation，
 * naoki19730528 家庭实证——nynpwsqimyz 走 UI 录链、kutvjtcqvwzn4 裸发协议复核服务端真消失）。
 * inner payload: [[null,null,["v2",18,null,["googleaccount"]]],"<memberId>"]
 * memberId = family/member/g/<id> 里的数字（listFamilyEntries 的 entries[].id 或 href 末段）。
 * rapt 说明：抓包 URL 带 rapt 参数（UI 重验证门的产物），但**裸发实测成功**——
 * 新鲜登录态本身即强认证，服务端不强制 rapt；万一账号态 stale 被拒（无成功载荷），
 * 调用方回落 UI 流程（那边自动过密码+TOTP 重验证门）。
 *
 * 假成功坑（2026-12-12 fyv3827 实证）：**200 + wrb.fr 非空载荷 ≠ 移除成功**——
 * 与 xN05r 邀请同病：服务端拒绝/未生效也回非空载荷，旧判定只看 hasResult 就报
 * "已移除"，子号被误标踢出但服务端成员纹丝不动。权威复核 = 渲染态 DOM：
 * 发后轮询 details 页直到 family/member/g/<id> 锚点消失才算数。 */
export async function removeMemberRpc(page, memberId, { authuser = 0 } = {}) {
  const send = await page.evaluate(async ({ memberId, authuser }) => {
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
    /* 成功载荷形状："wrb.fr","Csu7b","[[["AKctkz...==",300]]]"——必须见到 wrb.fr 非 null 载荷。
       应用层拒绝同形回 200+非空载荷：内层 [null,null,<code>] 解码出 resultCode 作拒因详情。 */
    const hasResult = /"wrb\.fr","Csu7b","[^n]/.test(text);
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    let resultCode = '';
    try {
      const wm = text.match(/"wrb\.fr","Csu7b","((?:[^"\\]|\\.)*)"/);
      const payload = wm ? JSON.parse(JSON.parse(`"${wm[1]}"`)) : null;
      if (Array.isArray(payload) && typeof payload[2] === 'number') resultCode = String(payload[2]);
    } catch { /* 解不出不致命——渲染态复核才是权威 */ }
    return { ok: r.status === 200 && !errCode && hasResult, status: r.status, errCode, resultCode, snippet: text.slice(0, 200) };
  }, { memberId: String(memberId), authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 100) }));
  if (!send.ok) return send;
  /* [null,null,<code>] 拒绝形短路——成员不会消失，别白等 */
  if (send.resultCode) {
    return { ...send, ok: false, rejected: true, error: `服务端拒绝 resultCode=${send.resultCode}` };
  }

  /* 权威复核：渲染态 details 页成员锚点消失 = 真移除（~25s 窗口，对齐邀请复核与 UI 兜底复核）。
     SSR fetch 不可信（成员行客户端渲染），必须用真实 page 渲染后查 DOM。 */
  const mid = String(memberId);
  for (let i = 0; i < 6; i++) {
    if (i === 0 || !page.url().includes('myaccount.google.com')) {
      await page.goto(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    }
    await page.waitForSelector('a[href*="family/member/"]', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);
    /* 0 个成员锚点 = 名单未渲染（渲染彩票），不可作"已消失"证据——管理员行恒在，
       至少 1 个 family/member/ 锚点才允许判 gone */
    const scan = await page.evaluate((id) => ({
      anchors: document.querySelectorAll('a[href*="family/member/"]').length,
      still: Boolean(document.querySelector(`a[href*="family/member/g/${id}"]`))
    }), mid).catch(() => ({ anchors: 0, still: true }));
    if (scan.anchors > 0 && !scan.still) return { ...send, ok: true, verified: true };
    if (i < 5) await page.waitForTimeout(2500);
  }
  return { ...send, ok: false, rejected: true, error: `协议回执看似成功但成员仍在（渲染态复核 ~25s 未消失，疑似服务端未生效）${send.resultCode ? ` resultCode=${send.resultCode}` : ''}` };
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

    /* wrb.fr 结果码（2026-12-11 实证双形状）：
       成功 [["<rwd>",300]] 嵌套数组；拒绝 [null,null,<code>]——
       code=7 = 与邀请人不在同一国家/地区（join/error 页有本地化原因文案）。 */
    let resultCode = null;
    try {
      const wm = text.match(/"wrb\.fr","SZ903d","((?:[^"\\]|\\.)*)"/);
      const payload = wm ? JSON.parse(JSON.parse(`"${wm[1]}"`)) : null;
      if (Array.isArray(payload) && typeof payload[2] === 'number') resultCode = payload[2];
    } catch { /* 解不出走复核 */ }

    /* 复核：本 token 的 promo 链接消失 = 真进组。
       只认自己这条 token——多邀请并存时别的链接还在不算没生效（~15s 窗）。 */
    let gone = false;
    for (let i = 0; i < 5 && !gone; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      const re = decodeIn(await (await fetch(`${u}/family/pendinginvitations?hl=en`, { credentials: 'include' })).text());
      gone = !re.includes(`join/promo/t/${token}`);
    }
    if (gone) return { ok: true, state: 'joined', detail: '已加入家庭组' };

    if (resultCode != null) {
      /* 拒绝原因取证：join/error 页正文有本地化说明（国家不匹配/邀请过期等） */
      let reason = '';
      try {
        const eh = await (await fetch(`${u}/family/join/error/t/${token}?hl=en`, { credentials: 'include' })).text();
        const t = eh.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const m = t.match(/You can't join[^.]{0,200}|unable to join[^.]{0,200}|same country[^.]{0,160}|different countr[^.]{0,160}|expired[^.]{0,120}|revoked[^.]{0,120}|无法加入[^。]{0,200}|同一个国家[^。]{0,120}|已过期[^。]{0,80}|被撤销[^。]{0,80}/i);
        if (m) reason = m[0].trim().slice(0, 160);
      } catch { /* 原因拿不到就算了 */ }
      return { ok: false, state: 'rejected', resultCode, error: `加入被拒 code=${resultCode}${reason ? `: ${reason}` : ''}`, snippet: text.slice(0, 200) };
    }
    return { ok: false, state: 'unknown', error: 'RPC 200 但邀请仍在（未生效？）', snippet: text.slice(0, 200) };
  }, { authuser, token, at: step1.at, fSid: step1.fSid, bl: step1.bl }).catch((e) => ({ ok: false, state: 'unknown', error: String(e.message || e).slice(0, 100) }));
  return { ...step3, token, promoToken: step1.promoToken };
}
