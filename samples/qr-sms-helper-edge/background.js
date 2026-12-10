/**
 * Google QR SMS Auto - Background Service Worker v2.1
 * 借鉴与改编自: https://github.com/havenicec/google-qr-sms-helper (MIT License, Copyright (c) 2026 havenicec)
 * v2.1 修复: 使用 MAIN world 注入解决 SameSite cookie 问题，增加多级降级策略
 * v2.3: 所有网络步骤加硬超时 + 进度回报，避免卡在「正在识别并注入...」
 */
const IPAD_MINI_UA = "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const CONSOLE_AUTO_URL = "https://console.cloud.google.com/?cloudshell=true&auto_qr_sms=1";
const EXPIRED_QR_ERROR = "二维码已过期或已使用，请回 Cloud Shell 重新生成二维码后再试";

function isExpiredPage(html) {
  return typeof html === "string" && /rel=["']canonical["'][^>]*\/shorturl\/error/.test(html);
}

function reportProgress(tabId, text) {
  if (!tabId) return;
  try {
    chrome.tabs.sendMessage(tabId, { action: "downgradeProgress", text }).catch(() => {});
  } catch (e) {}
}

async function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, Object.assign({ credentials: "include" }, init || {}, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function setupRules() {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2],
    addRules: [
      {
        id: 1, priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "User-Agent", operation: "set", value: IPAD_MINI_UA },
            { header: "Sec-CH-UA", operation: "remove" },
            { header: "Sec-CH-UA-Mobile", operation: "remove" },
            { header: "Sec-CH-UA-Platform", operation: "remove" },
            { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
            { header: "Sec-CH-UA-Model", operation: "remove" },
            { header: "Sec-CH-UA-Full-Version-List", operation: "remove" },
            { header: "Sec-CH-UA-Arch", operation: "remove" },
            { header: "Sec-CH-UA-Bitness", operation: "remove" }
          ]
        },
        condition: {
          urlFilter: "||accounts.google.com/*",
          resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"]
        }
      },
      {
        id: 2, priority: 10,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "User-Agent", operation: "set", value: IPHONE_UA },
            { header: "Sec-CH-UA", operation: "remove" },
            { header: "Sec-CH-UA-Mobile", operation: "remove" },
            { header: "Sec-CH-UA-Platform", operation: "remove" },
            { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
            { header: "Sec-CH-UA-Model", operation: "remove" },
            { header: "Sec-CH-UA-Full-Version-List", operation: "remove" }
          ]
        },
        condition: {
          urlFilter: "||accounts.google.com/devicephoneverification/*",
          resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"]
        }
      }
    ]
  });
}

chrome.runtime.onInstalled.addListener(setupRules);
chrome.runtime.onStartup.addListener(setupRules);
setupRules();

chrome.action.onClicked.addListener(async (tab) => {
  await chrome.storage.local.set({ autoRunEnabled: true, autoRunStartedAt: Date.now() });
  // 已经在 Google 验证/登录页时不要导航走，交给页面右下角面板按钮处理
  if (tab && tab.url && tab.url.startsWith("https://accounts.google.com/")) return;
  if (tab && tab.id && tab.url && !tab.url.startsWith("chrome://") && !tab.url.startsWith("edge://")) {
    await chrome.tabs.update(tab.id, { url: CONSOLE_AUTO_URL });
  } else {
    await chrome.tabs.create({ url: CONSOLE_AUTO_URL });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "downgradeQr") {
    const tabId = sender.tab ? sender.tab.id : null;
    handleDowngrade(msg.qrUrl, tabId).then(sendResponse).catch(err => {
      sendResponse({ ok: false, error: String(err) });
    });
    return true;
  }
  if (msg.action === "startAutoFlow") {
    chrome.storage.local.set({ autoRunEnabled: true, autoRunStartedAt: Date.now() }).then(() => {
      if (sender.tab && sender.tab.id) {
        chrome.tabs.update(sender.tab.id, { url: CONSOLE_AUTO_URL });
      } else {
        chrome.tabs.create({ url: CONSOLE_AUTO_URL });
      }
      sendResponse({ ok: true });
    });
    return true;
  }
});

function extractParams(html) {
  let at = "", dsh = "", tl = "";
  const atPatterns = [
    /"SNlM0e"\s*:\s*"([^"]+)"/,
    /SNlM0e\\x22:\\x22([^\\]+)/,
    /SNlM0e['"]\s*:\s*['"]([\w._-]+)/
  ];
  for (const p of atPatterns) {
    const m = html.match(p);
    if (m && m[1]) { at = m[1]; break; }
  }
  const dshPatterns = [
    /"Qzxixc"\s*:\s*"([^"]+)"/,
    /Qzxixc\\x22:\\x22([^\\]+)/,
    /Qzxixc['"]\s*:\s*['"]([\w._-]+)/,
    /dsh=([A-Za-z0-9_.-]{10,})/
  ];
  for (const p of dshPatterns) {
    const m = html.match(p);
    if (m && m[1]) { dsh = m[1]; break; }
  }
  const tlPatterns = [
    // 2026-12: Google moved the build label to WIZ_global_data.cfb2h
    /"cfb2h"\s*:\s*"([^"]+)"/,
    /cfb2h\\x22:\\x22([^\\]+)/,
    /key:\s*['"]ds:0['"][^\}]*data:\s*\["([^"]+)"\]/,
    /"tl"\s*:\s*"(ADG-[A-Za-z0-9_-]+)"/,
    /tl\\x22:\\x22(ADG-[^\\]+)/,
    /ADG-[A-Za-z0-9_-]+/,
    /tl=([A-Za-z0-9_-]{5,})/
  ];
  for (const p of tlPatterns) {
    const m = html.match(p);
    if (m) { tl = m[1] || m[0]; break; }
  }
  return { at, dsh, tl };
}

async function resolveShortUrl(qrUrl) {
  try {
    const r = await fetchWithTimeout(qrUrl, { redirect: "manual" }, 8000);
    const loc = r.headers.get("location");
    if (loc) {
      if (loc.includes("accounts.google.com")) return loc;
      try {
        const r2 = await fetchWithTimeout(loc, { redirect: "manual" }, 8000);
        const loc2 = r2.headers.get("location");
        if (loc2) return loc2;
      } catch (e) {}
      return loc;
    }
  } catch (e) {}
  try {
    const r = await fetchWithTimeout(qrUrl, {}, 10000);
    if (r.url && r.url.includes("accounts.google.com")) return r.url;
    const html = await r.text();
    const m = html.match(/devicephoneverification\/begin\?[^"'\s<>]+/);
    if (m) {
      return "https://accounts.google.com/" + m[0].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&").replace(/&quot;.*$/, "");
    }
    return r.url;
  } catch (e) {
    return qrUrl;
  }
}

async function fetchInMainWorld(tabId, url) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (u) => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        const r = await fetch(u, { credentials: "include", signal: ctrl.signal });
        clearTimeout(timer);
        return await r.text();
      } catch (e) { return ""; }
    },
    args: [url]
  });
  return (results && results[0] && results[0].result) ? results[0].result : "";
}

async function rpcInMainWorld(tabId, rpcid, payload, sourcePath, tl, at) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (rpcid, payload, sourcePath, tl, at) => {
      const url = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sourcePath}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
      const body = new URLSearchParams({
        "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]),
        "at": at
      });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const r = await fetch(url, {
          method: "POST", credentials: "include", signal: ctrl.signal,
          headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
          body: body.toString()
        });
        return await r.text();
      } finally {
        clearTimeout(timer);
      }
    },
    args: [rpcid, payload, sourcePath, tl, at]
  });
  return (results && results[0] && results[0].result) ? results[0].result : "";
}

async function rpcFallback(rpcid, payload, sourcePath, tl, at) {
  const url = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sourcePath}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
  const body = new URLSearchParams({
    "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]),
    "at": at
  });
  const r = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: body.toString()
  }, 12000);
  return await r.text();
}

async function callRpc(tabId, rpcid, payload, sourcePath, tl, at) {
  if (tabId) {
    try {
      const r = await rpcInMainWorld(tabId, rpcid, payload, sourcePath, tl, at);
      if (r) return r;
    } catch (e) {}
  }
  return await rpcFallback(rpcid, payload, sourcePath, tl, at);
}

async function handleDowngrade(qrUrl, tabId) {
  let targetUrl = qrUrl;
  const scMatch = String(qrUrl).match(/g\.co\/verify\/([A-Za-z0-9_-]+)/);

  if (scMatch) {
    // 关键：不要在 Service Worker 里 fetch g.co/verify。二维码是一次性的，
    // 后台 fetch 可能把它消耗掉或绑到错误会话，导致后面被弹回二维码页。
    // 直接换成同源 shorturl，在页面上下文里取。
    targetUrl = "https://accounts.google.com/shorturl?ns=1&sc=" + encodeURIComponent(scMatch[1]);
  } else if (targetUrl.includes("g.co/")) {
    reportProgress(tabId, "正在展开短链...");
    targetUrl = await resolveShortUrl(qrUrl);
    if (String(targetUrl).includes("/shorturl/error")) {
      throw new Error(EXPIRED_QR_ERROR);
    }
  }

  reportProgress(tabId, "正在读取验证页并提取令牌...");
  let at = "", dsh = "", tl = "";
  let expired = false;

  // 策略 A: MAIN world 注入 fetch（同源、带页面完整 session cookies）
  if (tabId) {
    try {
      const html = await fetchInMainWorld(tabId, targetUrl);
      if (isExpiredPage(html)) expired = true;
      else if (html) ({ at, dsh, tl } = extractParams(html));
    } catch (e) {}
  }
  if (expired) {
    throw new Error(EXPIRED_QR_ERROR);
  }

  // 策略 B: Service Worker 直接 fetch
  if (!at || !dsh || !tl) {
    try {
      const resp = await fetchWithTimeout(targetUrl, {}, 12000);
      if (resp.url && resp.url.includes("/shorturl/error")) expired = true;
      const html = await resp.text();
      if (isExpiredPage(html)) expired = true;
      const ex = extractParams(html);
      if (!at && ex.at) at = ex.at;
      if (!dsh && ex.dsh) dsh = ex.dsh;
      if (!tl && ex.tl) tl = ex.tl;
    } catch (e) {}
  }
  if (expired) {
    throw new Error(EXPIRED_QR_ERROR);
  }

  // 策略 C: 从当前页面 HTML 提取（QR 页面自身可能包含这些参数）
  if ((!at || !dsh || !tl) && tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId }, world: "MAIN",
        func: () => document.documentElement.innerHTML
      });
      if (results && results[0] && results[0].result) {
        const ex = extractParams(results[0].result);
        if (!at && ex.at) at = ex.at;
        if (!dsh && ex.dsh) dsh = ex.dsh;
        if (!tl && ex.tl) tl = ex.tl;
      }
    } catch (e) {}
  }

  if (!at || !dsh || !tl) {
    const missing = [];
    if (!at) missing.push("SNlM0e");
    if (!dsh) missing.push("Qzxixc");
    if (!tl) missing.push("TL");
    throw new Error("未能提取: " + missing.join(" / ") + "（已尝试 MAIN world / SW fetch / 页面提取）");
  }

  reportProgress(tabId, "令牌已提取，正在发送 MypxBd...");
  await callRpc(tabId, "MypxBd", [tl, dsh, false, null, null, false, null, null, "browser"], "%2Fdevicephoneverification%2Finitiate", tl, at);

  reportProgress(tabId, "正在读取 consent...");
  const consentUrl = `https://accounts.google.com/devicephoneverification/consent?flow=browser&plt&dsh=${encodeURIComponent(dsh)}&hl=en&tl=${encodeURIComponent(tl)}`;
  let rid = "";

  if (tabId) {
    try {
      const consentHtml = await fetchInMainWorld(tabId, consentUrl);
      const m = consentHtml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
      if (m) rid = m[0];
    } catch (e) {}
  }
  if (!rid) {
    try {
      const consentResp = await fetchWithTimeout(consentUrl, {}, 8000);
      const consentHtml = await consentResp.text();
      const m = consentHtml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
      if (m) rid = m[0];
    } catch (e) {}
  }

  // 2026-12 起 consent 页变成 SPA 外壳，通常拿不到 UUID。
  // 实测 MypxBd + idv_xdevice=1 已足够跳短信选择页，所以不再抛错，直接跳过 YDtwf。
  let ydResp = "";
  if (rid) {
    reportProgress(tabId, "正在发送 YDtwf...");
    try {
      ydResp = await callRpc(tabId, "YDtwf", [null, rid, dsh, 7, null, tl, false], "%2Fdevicephoneverification%2Fmodacintro", tl, at);
    } catch (e) {}
  }
  reportProgress(tabId, rid ? "降级完成，正在跳转选择页..." : "consent 已跳过，正在跳转选择页...");
  return { ok: true, rid, ydResp, consentSkipped: !rid };
}