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
    const details = await fetch(`${base}/u/${authuser}/family/details?hl=en`, { credentials: 'include' });
    const html = await details.text();
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const fSid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at) return { ok: false, error: '无 at 令牌（会话死/未登录）', detail: html.slice(0, 100) };
    const inner = [[null, null, ['v2', 18, null, ['googleaccount']]], [[null, [email], null, 3, null, null, null, null, null, 1, email]]];
    const outer = [[['xN05r', JSON.stringify(inner), null, 'generic']]];
    const qs = new URLSearchParams({
      rpcids: 'xN05r', 'source-path': '/family/invitemembers',
      'f.sid': fSid || '', bl: bl || '', hl: 'en',
      'soc-app': '1', 'soc-platform': '1', 'soc-device': '2'
    });
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(outer)) + '&at=' + encodeURIComponent(at) + '&';
    const r = await fetch(`${base}/_/AccountSettingsUi/data/batchexecute?${qs}`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body
    });
    const text = await r.text();
    const errCode = text.match(/null,null,null,\[(\d+)\]/)?.[1];
    const hasResult = /"wrb\.fr","xN05r","[^n]/.test(text);
    return { ok: r.status === 200 && !errCode && hasResult, status: r.status, errCode, snippet: text.slice(0, 220) };
  }, { email, authuser }).catch((e) => ({ ok: false, error: String(e.message || e).slice(0, 120) }));
}

/** 从 family/details HTML 解析成员+待处理邀请（逆向对齐 family_proto.py parse_members）。
 * 返回 [{kind:'member'|'invitation', id, name, email, role}] */
export async function listFamilyEntries(page, { authuser = 0 } = {}) {
  return page.evaluate(async ({ authuser }) => {
    const html = await (await fetch(`https://myaccount.google.com/u/${authuser}/family/details?hl=en`, { credentials: 'include' })).text();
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
    return { entries: out, htmlLen: html.length };
  }, { authuser }).catch((e) => ({ entries: [], error: String(e.message || e).slice(0, 100) }));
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
