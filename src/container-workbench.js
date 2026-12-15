import { pageText } from './google/common.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
import { readSignedInEmails, listBrowserAccountsProto } from './google/session.js';
import { sameGoogleAccount } from './util/gmail.js';

/**
 * Cloud Shell 页面归类（cookie 态云健康判据，与 login 挑战页分类器同族）：
 *   disabled = 「has been disabled / terminated due to」——Google 云服务级 TOS 封禁
 *   verify   = 风控验证门（"Verify your info"/challenge URL）——社区说的「未解锁弹验证」
 *   clean    = 留在 shell.cloud.google.com 且无上述标记（含正常 welcome/provisioning）
 *   unknown  = 空白/重定向跑飞/证据不足
 * 判定顺序固定 disabled → verify → clean：封禁页上同时有 "Authorize Cloud Shell"
 * 正常文案（yezthjxbsu 实测），先判 disabled 才不会被吃成 clean。
 */
export function classifyCloudShellPage(url, text) {
  const t = String(text || '');
  const u = String(url || '');
  if (/has been disabled for your account|disabled due to|session was terminated|violation of (our|the) terms/i.test(t)) return 'disabled';
  if (
    /verify your info|verify some info|verify your (account|identity)|prove it'?s you|confirm (it'?s you|your identity)|help us keep your account safe|验证您的/i.test(t) ||
    /accounts\.google\.com.*(challenge|verify)/i.test(u)
  ) {
    return 'verify';
  }
  if (/cloud shell/i.test(t) && /shell\.cloud\.google\.com/i.test(u)) return 'clean';
  return 'unknown';
}

/**
 * 识别「原绑定手机号 / 原设备」验证（此类账号无法通过外部接码完成 GCP 验证，应直接跳过）。
 * 绝不误杀 /challenge/iap/verify（填码页可能回显刚刚提交的新号）及掩码邮箱（ab•••12@gmail.com）。
 */
export function detectBoundPhoneChallenge(url, text) {
  const u = String(url || '');
  const t = String(text || '');
  if (/\/challenge\/iap\/verify(?:[/?#]|$)/i.test(u)) return { matched: false, reason: '' };

  const urlHit = /\/challenge\/(ipp|kpp|dp|az|bc)(?:[/?#]|$)/i.exec(u);
  if (urlHit) return { matched: true, reason: `url:${urlHit[1].toLowerCase()}` };

  const textNoEmail = t.replace(/\S+@\S+/g, ' ');
  const hasMaskedPhone = /(?:[•●*]{2,}[\s\-()]*){1,}[•●*\s\-()]*\d{2,4}\b|尾号[为是：:\s]*\d{2,4}/.test(textNoEmail);
  const hasBoundText =
    /confirm the (?:recovery )?phone number you (?:provided|added)|confirm your recovery phone|phone number you (?:provided|added) in your security settings|enter the phone number you added to your account|get a verification code at|tap yes on your (?:phone|device)|确认您(?:在安全设置中提供的|的辅助|已绑定的)(?:电话|手机)号码|输入您添加到(?:此)?账(?:号|户)的(?:电话|手机)号码|获取(?:短信)?验证码[，,\s]*接收号码|向尾号|在您的手机上点按|点击手机上的/i.test(
      textNoEmail
    );

  if (!hasMaskedPhone && !hasBoundText) return { matched: false, reason: '' };

  if (/\/uplevelingstep\/selection/i.test(u)) {
    const hasOpenNewPhoneOption =
      /\b(?:verify your phone number|enter a phone number|provide a phone number)\b|使用新手机|输入新手机号/i.test(textNoEmail) &&
      !hasBoundText;
    if (hasOpenNewPhoneOption && !hasMaskedPhone) return { matched: false, reason: '' };
  }

  return {
    matched: true,
    reason: hasMaskedPhone ? 'masked_phone' : 'bound_phone_prompt'
  };
}


/**
 * shell 页机械前置（不含任何验证挑战操作）：ToS 同意框勾选 → Start 点亮后点击 →
 * 等 provisioning → 若出现 Verify 门则点开挑战 tab。返回:
 *   { gate: true }  验证门已点，挑战页应由人工完成
 *   { clean: true } 无验证门直通（已解锁，无需人工）
 *   { disabled: true } / { unknown: true }
 */
export async function pushShellPreamble(page, { rounds = 14, log = () => {} } = {}) {
  for (let i = 0; i < rounds; i++) {
    await sleep(4000);
    const txt = await pageText(page).catch(() => '');
    if (/has been disabled for your account|disabled due to|session was terminated|violation of (our|the) terms/i.test(txt)) return { disabled: true };
    const vb = page.locator('button:has-text("Verify"), [role="button"]:has-text("Verify"), a:has-text("Verify")').first();
    if (await vb.isVisible({ timeout: 900 }).catch(() => false)) {
      const prePages = new Set(page.context().pages()); // 点门前快照：事后只认新开挑战 tab
      const preTls = new Set([...prePages].map((p) => p.url().match(/[?&]TL=([^&]+)/)?.[1]).filter(Boolean));
      await vb.click().catch(() => {});
      log('Verify 门已点，挑战页交人工');
      return { gate: true, prePages, preTls };
    }
    const startBtn = page.locator('button:has-text("Start Cloud Shell"), [role="button"]:has-text("Start Cloud Shell")').first();
    if (/I agree that my use|Start Cloud Shell/i.test(txt) && (await startBtn.isVisible({ timeout: 700 }).catch(() => false))) {
      // 同意框未勾时 Start 为 disabled——先勾框、回读勾选态、等点亮再点
      const agree = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')].filter((el) => el.getClientRects().length);
        const isOn = (el) => el.checked === true || el.getAttribute('aria-checked') === 'true' || el.classList.contains('mat-checkbox-checked') || el.closest('.mat-checkbox-checked');
        const box = boxes.find((el) => !isOn(el)) || boxes[0];
        if (!box) return { checked: true };
        if (isOn(box)) return { checked: true };
        box.click();
        if (!isOn(box)) {
          const host = (box.id && document.querySelector(`label[for="${CSS.escape(box.id)}"]`)) || box.closest('label') || box.closest('mat-checkbox, .mat-checkbox, [class*="checkbox"]');
          if (host) host.click();
        }
        return { checked: Boolean(isOn(box)) };
      }).catch(() => ({ checked: false }));
      await sleep(900);
      const enabled = await startBtn.isEnabled({ timeout: 3500 }).catch(() => false);
      if (agree.checked && enabled) {
        await startBtn.click().catch(() => {});
        log('已勾选同意并点 Start Cloud Shell');
      }
      continue;
    }
    if (/cloud shell is loading|provisioning|正在加载/i.test(txt)) continue;
    if (/cloud shell/i.test(txt) && /shell\.cloud\.google\.com/i.test(page.url())) return { clean: true };
  }
  return { unknown: true };
}


/** 对单个挑战页做 QR→SMS 降级（幂等）：
 *  uplevelingstep/selection → 点 "Verify your phone number"（可见时）
 *  challenge/iap/qrcode   → /challenge/iap?idv_xdevice=1 直跳原生收码页（实测验证） */
async function downgradeChallengePage(ch, log) {
  /* 2026-12-04 改版：DNR 层已用 Playwright route() 等价实现（armMobileUaRoute，
     在点 Verify 前武装）——删 sec-ch-ua* 头与 UA 改写都在浏览器网络层完成，
     不再需要插件。余下优先级：① 选择页点第二项 SMS（用户明确指示：不点第一项 QR）
             ② QR 页找插件注入面板按钮点它（有则顺手用，无也不依赖）
             ③ 兜底 armSmsChannel 武装链（成功才跳 idv_xdevice，失败留 QR 如实报错） */
  const sleep2 = sleep;
  // 0) 命中原绑定手机号/原设备验证：立刻停手，不点击、不降级、不取号
  const initBound = detectBoundPhoneChallenge(ch.url(), await pageText(ch).catch(() => ''));
  if (initBound.matched) {
    log(`挑战页要求原绑定手机号验证（${initBound.reason}），跳过降级`);
    return;
  }
  // ① 选择页：点 SMS 选项
  if (/uplevelingstep/.test(ch.url())) {
    const opt = ch.locator('text=/Verify your phone number|使用电话|手机验证|短信/i').first();
    if (await opt.isVisible({ timeout: 5000 }).catch(() => false)) {
      await opt.click({ timeout: 8000 }).catch(() => {});
      await ch.waitForURL(/challenge\/iap/, { timeout: 20000 }).catch(() => {});
      await sleep2(2500);
      log('选择页已点 SMS 项（第二项）');
    }
  }
  // ② QR 页：优先用插件面板按钮
  if (/challenge\/iap\/qrcode/.test(ch.url())) {
    const pluginBtn = await ch.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      const b = btns.find((x) => /降级到短信|一键降级/.test(x.textContent || ''));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }).catch(() => null);
    if (pluginBtn) {
      await ch.mouse.click(pluginBtn.x, pluginBtn.y);
      log('已点插件降级按钮，等插件跳转');
      await ch.waitForURL(/challenge\/iap(?!\/qrcode)/, { timeout: 20000 }).catch(() => {});
      await sleep2(3000);
      log(`插件降级后: ${ch.url().slice(0, 80)}`);
      return;
    }
    // ③ 插件不在岗——自己的武装链兜底
    log('插件面板未检测到，退化武装链');
    const { armSmsChannel, IPAD_UA } = await import('./google/qr-downgrade.js');
    let armed = false;
    if (!ch.__smsArmed) {
      const arm = await armSmsChannel(ch.context(), ch, { log }).catch((e) => ({ ok: false, detail: String(e.message || e).slice(0, 60) }));
      ch.__smsArmed = true;
      armed = Boolean(arm?.ok);
      if (!armed) {
        /* 服务端通道没武装成功时强跳 idv_xdevice 只是渲染出假表单——提交必弹
           Something went wrong（S2 实证）。不跳，留 QR 页如实报失败。 */
        log(`武装链未成功（不跳假表单）: ${arm?.detail || '?'}`);
        return;
      }
    }
    try {
      const cdp = await ch.context().newCDPSession(ch);
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: IPAD_UA });
    } catch {}
    const target = ch.url().replace('/challenge/iap/qrcode', '/challenge/iap').replace(/&idv_xdevice=[^&]*/g, '');
    await ch.goto(target + (target.includes('?') ? '&' : '?') + 'idv_xdevice=1', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await sleep2(2500);
  }
  log(`SMS 降级完成: ${ch.url().slice(0, 80)}`);
}

/** Verify 门点开后找新挑战 tab 并降级到 SMS 收码形态。excludePages=点门前快照，
 * 只认新开 tab（窗口常残留上次烧死的 QR 页，抓到即误操作死 dsh）。 */
/** 纯等待挑战 tab，不做降级（2026-12-10 人工扫码模式）：
 *  与 challengeToSms 同款新鲜判定——降级链废弃后 QR 页只等人扫。 */
export async function waitChallengeTab(context, { excludePages, preTls, gate, timeoutMs = 30000 } = {}) {
  const isCh = (p) => /challenge\/iap|uplevelingstep/.test(p.url());
  const tlOf = (p) => p.url().match(/[?&]TL=([^&]+)/)?.[1] || '';
  /* 新鲜判定：在 excludePages 之外的新 tab，或（excludePages 内的旧 tab）TL 令牌变了。
     关键：excludePages 缺省时「新 tab」判据不能恒真——否则第一拍就把仍开着的
     旧挑战页（甚至池容器里别号的挑战页）当新鲜页返回，换新链路抓死页出不了图。 */
  const isFresh = (p) => isCh(p) && (
    (excludePages ? !excludePages.has(p) : false)
    || (preTls && tlOf(p) && !preTls.has(tlOf(p)))
  );
  let ch = null;
  const deadline = Date.now() + timeoutMs;
  /* 先查后睡 + 600ms 粒度（2026-12-14 换码提速）：tab 常秒开，先睡 1500 是白等一拍 */
  while (Date.now() < deadline && !ch) {
    for (const page of context.pages()) {
      if (page.isClosed() || !isFresh(page)) continue;
      // 共享窗口中的新页可能属于另一个账号。来源不明时禁止读取。
      if (gate) {
        const seen = new Set();
        let parent = page;
        while (parent && parent !== gate && !seen.has(parent)) {
          seen.add(parent);
          parent = await parent.opener().catch(() => null);
        }
        if (parent !== gate) continue;
      }
      ch = page;
      break;
    }
    if (!ch) await sleep(600);
  }
  return ch;
}

export async function challengeToSms(context, { log = () => {}, excludePages, preTls } = {}) {
  const isCh = (p) => /challenge\/iap|uplevelingstep/.test(p.url());
  /* 新鲜判定：新开 tab，或复用 tab 但 TL 令牌变了（Verify 常复用僵尸 tab 重开挑战——
     TL 是挑战会话身份证，变了就是新会话，复活过来的僵尸页可以安全用）。 */
  const tlOf = (p) => p.url().match(/[?&]TL=([^&]+)/)?.[1] || '';
  const isFresh = (p) => isCh(p) && (
    (excludePages ? !excludePages.has(p) : false)
    || (preTls && tlOf(p) && !preTls.has(tlOf(p)))
  );
  let ch = null;
  for (let i = 0; i < 14 && !ch; i++) {
    await sleep(1500);
    ch = context.pages().find(isFresh) || null;
  }
  if (!ch) { log('无新鲜挑战 tab（Verify 未开出/未复用刷新）'); return null; }
  /* 协议层快照：selection URL 是 B4hajb flow 描述符 continue/TL1 唯一来源，
     页面前进到 iap 后再也看不到——见一次捕一次（uplevel-proto 协议路径依赖）。 */
  const { stashUplevelCtx } = await import('./google/uplevel-proto.js');
  stashUplevelCtx(ch);
  ch.on('framenavigated', (f) => { if (f === ch.mainFrame()) stashUplevelCtx(ch); });
  await downgradeChallengePage(ch, log);
  stashUplevelCtx(ch);
  await ch.bringToFront().catch(() => {});
  return ch;
}

/** 人工阶段后台 watcher：持续把任何出现的 qrcode 挑战页降级成 SMS。
 *  覆盖：Verify 门由操作者自己点、挑战页晚出现、挑战中途重开等一切一次性步骤管不到的场景。
 *  直到 until promise 结算为止；同页同 URL 只处理一次，URL 变了（重开挑战）会再处理。 */
export function watchChallengeToSms(context, until, { log = () => {} } = {}) {
  const done = new Map(); // page -> 已处理的 url
  let stopped = false;
  until.finally(() => { stopped = true; }).catch(() => {});
  (async () => {
    while (!stopped) {
      await sleep(2000);
      if (stopped) return;
      for (const p of context.pages()) {
        try {
          const u = p.url();
          if (!/challenge\/iap\/qrcode|uplevelingstep/.test(u) || done.get(p) === u) continue;
          done.set(p, u);
          await downgradeChallengePage(p, log);
        } catch { /* 页面关了/正在跳，下轮再看 */ }
      }
    }
  })().catch(() => {});
}

/** One operator-owned tab. Never navigate a sibling's tab, enter credentials or automate a verification challenge. */
export async function runContainerStep({ action, email, context, confirm, log = () => {}, readSessions = readSignedInEmails, readText = pageText }) {
  if (!['login', 'shellunlock'].includes(action)) throw Error('未知容器操作');
  const target = email.trim().toLowerCase();
  /* scanless 槽位发现：authuser=email 单导航 + marker 复核（逐槽扫描串门死号连坐，已废除）。
     ok → 带准确槽位；signed_out/其他 → null（无活会话） */
  const find = async () => {
    const proto = await listBrowserAccountsProto(context, { allowNewTab: false }).catch(() => null);
    const hit = proto?.ok ? proto.accounts.find((a) => a.valid && sameGoogleAccount(a.email, target)) : null;
    if (hit && Number.isSafeInteger(hit.authuser) && hit.authuser >= 0) return { email: target, authuser: hit.authuser };
    const { verifyContainerAccount } = await import('./google/container-identity.js');
    const proof = await verifyContainerAccount(context, target);
    if (proof.ok && Number.isSafeInteger(proof.authuser) && proof.authuser >= 0) return { email: target, authuser: proof.authuser };
    return null;
  };
  const fail = (detail) => ({ ok: false, detail });
  const page = await context.newPage(); // Intentionally no fallback to the shared session.page.
  let handedOff = false;
  try {
    const before = await find();
    if (action === 'login' && before) return { ok: true, detail: '已在本容器登录，无需重复登录' };
    if (action === 'shellunlock' && !before) return fail('本容器没有该邮箱的登录会话，请先执行登录');
    const login = action === 'login';
    const url = login ? 'https://accounts.google.com/AddSession?continue=https%3A%2F%2Fmyaccount.google.com%2F'
      : `https://shell.cloud.google.com/?hl=en&authuser=${before.authuser}`;
    /* 移动身份必须在**第一次导航之前**武装：Emulation 是 per-page 的，页已加载完再设只影响
       之后的请求，而服务端是按「首请求身份」签发挑战分支的（桌面 → QR，移动 → selection）。
       登录动作不武装（正常登录要桌面身份），只有 shellunlock 这条要用移动身份。 */
    if (!login) {
      const { armMobileUaRoute } = await import('./google/qr-downgrade.js');
      await armMobileUaRoute(context, { log });
      await context.__mobileUaApply?.(page)?.catch?.(() => {});
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.bringToFront().catch(() => {});
    if (!login) {
      /* 机械前置自动化：ToS 勾选 + Start + provisioning + 点 Verify 门。
         只有验证挑战本身交人工——同意条款这种事不该卡住等操作者。 */
      const pre = await pushShellPreamble(page, { log });
      if (pre.disabled) return fail('Cloud Shell 已被 TOS 禁用');
      if (pre.clean) return { ok: true, state: 'clean', source: 'auto', detail: '无验证门，Cloud Shell 已可用' };
      /* gate：降级出 SMS 页后先跑 smsbower 自动接码（与母号路径同一套）。
         成功→直接复核 shell 状态返回，不扰人工；失败/无挑战页→掉回人工（watcher 维持 SMS 不变量）。 */
      if (pre.gate) {
        const chPage = await challengeToSms(context, { excludePages: pre.prePages, preTls: pre.preTls, log });
        if (chPage) {
          const chTxt = await pageText(chPage).catch(() => '');
          const bound = detectBoundPhoneChallenge(chPage.url(), chTxt);
          if (bound.matched) {
            log(`检测到原绑定手机号验证（${bound.reason}），自动跳过`);
            return { ok: false, state: 'bound_phone', skipped: true, detail: `账号已绑定原手机号（${bound.reason}），无法通过接码验证，已跳过` };
          }
        }
        if (chPage && !/qrcode/.test(chPage.url())) {
          const { runSmsVerification } = await import('./google/sms-verify.js');
          const smsr = await runSmsVerification(chPage, { email, log }, { country: { dial: '44', iso: 'GB', name: 'United Kingdom' } }).catch((e) => ({ ok: false, detail: String(e.message || e).slice(0, 80) }));
          if (smsr?.state === 'bound_phone') {
            log('检测到原绑定手机号验证，自动跳过');
            return { ok: false, state: 'bound_phone', skipped: true, detail: smsr.detail || '账号已绑定原手机号，无法通过接码验证，已跳过' };
          }
          if (smsr?.ok) {
            // 收码通过：挑战页自闭/跳转，复核 shell 是否放行
            await sleep(5000);
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
            await sleep(8000);
            const txt2 = await readText(page).catch(() => '');
            if (/cloud shell/i.test(txt2) && /shell\.cloud\.google\.com/i.test(page.url()) && !/verify your|start cloud shell|i agree/i.test(txt2)) {
              return { ok: true, state: 'clean', source: 'sms-auto', detail: 'SMS 自动验证通过，Cloud Shell 解锁' };
            }
            return fail('SMS 验证提交后 shell 仍未放行，请人工查看现场');
          }
          // 自动接码失败——掉回人工（可能号段被拒/要人脸等）
        }
      }
      // gate/unknown 都交人工：gate=已点开挑战页；unknown=状态不明，让人看现场决定
    }
    handedOff = true;
    const confirmMsg = login ? `请在官方页面登录 ${email}。返回账号页后会自动复核，也可手动复核。` : `请在官方页面确认是 ${email}，按提示验证；看到可用终端后再确认。`;
    /* 人工期维持 SMS 不变量：操作者自己点 Verify、挑战页晚开/重开，watcher 都会自动降级。
       confirm 是个长 promise——watcher 跑到它结算为止。 */
    const cp = confirm(confirmMsg, page);
    if (!login) watchChallengeToSms(context, cp, { log });
    const answer = await cp;
    if (answer !== 'done') {
      handedOff = false; // Skip/timeout only closes our unfinished tab, never the shared container.
      return fail(({ skip: '已手动跳过', timeout: '等待人工操作超时', closed: '操作标签页已关闭', stopped: '操作已停止' })[answer] || '未确认');
    }

    // Use a disposable tab to recheck; never navigate away from the operator's login/challenge/terminal.
    const probe = await context.newPage();
    let after;
    try { after = await find(); } finally { await probe.close().catch(() => {}); }
    if (!after) return fail('复核未找到目标邮箱，未记为成功');
    if (login) return { ok: true, detail: '已在容器会话中复核目标邮箱' };
    const current = new URL(page.url());
    if (current.origin !== 'https://shell.cloud.google.com' || current.searchParams.get('authuser') !== String(after.authuser) || before.authuser !== after.authuser) {
      return fail('无法确认终端仍属于目标账号，未记为成功');
    }
    const text = await readText(page);
    const state = classifyCloudShellPage(current.href, text);
    if (state !== 'clean' || /cloud shell is (?:loading|provisioning)|start cloud shell|i agree to/i.test(text)) {
      return fail(state === 'disabled' ? 'Cloud Shell 已被禁用' : '尚未确认终端可用；请在官方页面完成操作后重试');
    }
    return { ok: true, state: 'clean', source: 'operator', detail: '用户确认此账号的 Cloud Shell 终端已可用' };
  } finally {
    const { disarmMobileUaRoute } = await import('./google/qr-downgrade.js');
    await disarmMobileUaRoute(context).catch(() => {});
    // 永不关闭容器的最后一个存活标签页（关掉唯一标签页会连带关闭整个 Chrome/Roxy 容器窗）
    const liveTabs =
      typeof context.pages === 'function'
        ? context.pages().filter((p) => (typeof p?.isClosed === 'function' ? !p.isClosed() : true))
        : null;
    const canCloseTab = liveTabs ? liveTabs.length > 1 : true;
    if (!handedOff && !page.isClosed() && canCloseTab) await page.close().catch(() => {});
  }
}
