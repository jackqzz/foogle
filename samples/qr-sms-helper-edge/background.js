/**
 * Google QR SMS Auto - Background Service Worker v2.4
 * Based on: https://github.com/havenicec/google-qr-sms-helper (MIT, havenicec)
 * v2.4: Fix TL extraction - resolve g.co short URL via MAIN world + hidden tab fallback
 */
const IPAD_MINI_UA = "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const CONSOLE_AUTO_URL = "https://console.cloud.google.com/?cloudshell=true&auto_qr_sms=1";

const IPAD_HEADERS = [
  { header: "User-Agent", operation: "set", value: IPAD_MINI_UA },
  { header: "Sec-CH-UA", operation: "remove" },
  { header: "Sec-CH-UA-Mobile", operation: "remove" },
  { header: "Sec-CH-UA-Platform", operation: "remove" },
  { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
  { header: "Sec-CH-UA-Model", operation: "remove" },
  { header: "Sec-CH-UA-Full-Version-List", operation: "remove" },
  { header: "Sec-CH-UA-Arch", operation: "remove" },
  { header: "Sec-CH-UA-Bitness", operation: "remove" }
];
const IPHONE_HEADERS = [
  { header: "User-Agent", operation: "set", value: IPHONE_UA },
  { header: "Sec-CH-UA", operation: "remove" },
  { header: "Sec-CH-UA-Mobile", operation: "remove" },
  { header: "Sec-CH-UA-Platform", operation: "remove" },
  { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
  { header: "Sec-CH-UA-Model", operation: "remove" },
  { header: "Sec-CH-UA-Full-Version-List", operation: "remove" }
];
const RES_TYPES = ["main_frame", "sub_frame", "xmlhttprequest", "other"];

function setupRules() {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2, 3, 4, 5, 6],
    addRules: [
      { id: 1, priority: 1, action: { type: "modifyHeaders", requestHeaders: IPAD_HEADERS }, condition: { urlFilter: "||accounts.google.com/challenge/*", resourceTypes: RES_TYPES } },
      { id: 3, priority: 1, action: { type: "modifyHeaders", requestHeaders: IPAD_HEADERS }, condition: { urlFilter: "||accounts.google.com/uplevelingstep/*", resourceTypes: RES_TYPES } },
      { id: 4, priority: 1, action: { type: "modifyHeaders", requestHeaders: IPAD_HEADERS }, condition: { urlFilter: "||accounts.google.com/_/IdvUplevelingUi/*", resourceTypes: RES_TYPES } },
      { id: 2, priority: 10, action: { type: "modifyHeaders", requestHeaders: IPHONE_HEADERS }, condition: { urlFilter: "||accounts.google.com/devicephoneverification/*", resourceTypes: RES_TYPES } },
      { id: 5, priority: 10, action: { type: "modifyHeaders", requestHeaders: IPHONE_HEADERS }, condition: { urlFilter: "||accounts.google.com/_/DevicePhoneVerificationUi/*", resourceTypes: RES_TYPES } }
    ]
  });
}

chrome.runtime.onInstalled.addListener(setupRules);
chrome.runtime.onStartup.addListener(setupRules);
setupRules();

chrome.action.onClicked.addListener(async (tab) => {
  await chrome.storage.local.set({ autoRunEnabled: true, autoRunStartedAt: Date.now() });
  if (tab && tab.id && tab.url && !tab.url.startsWith("chrome://") && !tab.url.startsWith("edge://")) {
    await chrome.tabs.update(tab.id, { url: CONSOLE_AUTO_URL });
  } else {
    await chrome.tabs.create({ url: CONSOLE_AUTO_URL });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "downgradeQr") {
    const tabId = sender.tab ? sender.tab.id : null;
    handleDowngrade(msg.qrUrl, tabId, msg.pageUrl || "", msg.fullUrl || "", msg.pageTl || "", msg.pageDsh || "", msg.pageAt || "").then(sendResponse).catch(err => {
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

function extractParams(html, pageUrl) {
  let at = "", dsh = "", tl = "";

  const atPatterns = [/"SNlM0e"\s*:\s*"([^"]+)"/, /SNlM0e\\x22:\\x22([^\\]+)/];
  for (const p of atPatterns) { const m = html.match(p); if (m && m[1]) { at = m[1]; break; } }

  const dshPatterns = [/"Qzxixc"\s*:\s*"([^"]+)"/, /Qzxixc\\x22:\\x22([^\\]+)/, /dsh=([A-Za-z0-9_.-]{10,})/];
  for (const p of dshPatterns) { const m = html.match(p); if (m && m[1]) { dsh = m[1]; break; } }

  const tlPatterns = [
    /key:\s*['"]ds:0['"][^\}]*data:\s*\[\s*"([^"]+)"\]/,
    /"tl"\s*:\s*"([^"]{5,})"/,
    /tl\\x22:\\x22([^\\]{5,}?)\\x22/,
    /ADG-[A-Za-z0-9_-]+/,
    /AF_initDataCallback\(\{[^}]*key:\s*'ds:0'[^}]*data:\s*\[\s*"([^"]+)"/
  ];
  for (const p of tlPatterns) { const m = html.match(p); if (m) { tl = m[1] || m[0]; break; } }

  if (!tl) {
    const allUrls = html.match(/tl=([A-Za-z0-9_.-]{5,})/g);
    if (allUrls && allUrls.length > 0) tl = allUrls[0].replace("tl=", "");
  }

  if (!tl && pageUrl) {
    try {
      const u = new URL(pageUrl);
      const tlParam = u.searchParams.get("tl");
      if (tlParam) tl = tlParam;
    } catch (e) {}
  }

  if (!tl) {
    const dsBlocks = html.matchAll(/data:\s*\[\s*"([^"]{10,})"\s*\]/g);
    for (const dm of dsBlocks) {
      if (dm[1] && !dm[1].includes(" ") && dm[1].length < 100) { tl = dm[1]; break; }
    }
  }

  return { at, dsh, tl };
}

async function resolveInMainWorld(tabId, url) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId }, world: "MAIN",
      func: async (u) => {
        try {
          const r = await fetch(u, { credentials: "include", redirect: "follow" });
          return r.url || "";
        } catch (e) { return ""; }
      },
      args: [url]
    });
    return (results && results[0] && results[0].result) || "";
  } catch (e) { return ""; }
}

async function resolveViaTab(gcoUrl) {
  return new Promise(async (resolve) => {
    let done = false;
    try {
      const tab = await chrome.tabs.create({ url: gcoUrl, active: false });
      const check = async () => {
        if (done) return;
        try {
          const info = await chrome.tabs.get(tab.id);
          if (info.url && info.url.includes("accounts.google.com")) {
            done = true;
            chrome.tabs.remove(tab.id).catch(() => {});
            resolve(info.url);
          } else if (!done) {
            setTimeout(check, 500);
          }
        } catch (e) { if (!done) { done = true; resolve(""); } }
      };
      setTimeout(check, 1500);
      setTimeout(() => { if (!done) { done = true; chrome.tabs.remove(tab.id).catch(() => {}); resolve(""); } }, 10000);
    } catch (e) { resolve(""); }
  });
}

async function resolveShortUrl(qrUrl) {
  try {
    const r = await fetch(qrUrl, { redirect: "manual" });
    const loc = r.headers.get("location");
    if (loc) {
      if (loc.includes("accounts.google.com")) return loc;
      try { const r2 = await fetch(loc, { redirect: "manual" }); const loc2 = r2.headers.get("location"); if (loc2) return loc2; } catch (e) {}
      return loc;
    }
  } catch (e) {}
  try {
    const r = await fetch(qrUrl, { credentials: "include" });
    if (r.url && r.url.includes("accounts.google.com")) return r.url;
    const html = await r.text();
    const m = html.match(/devicephoneverification\/begin\?[^"'\s<>]+/);
    if (m) return "https://accounts.google.com/" + m[0].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&").replace(/&quot;.*$/, "");
    return r.url;
  } catch (e) { return qrUrl; }
}

async function fetchInMainWorld(tabId, url) {
  const results = await chrome.scripting.executeScript({
    target: { tabId }, world: "MAIN",
    func: async (u) => {
      try { const r = await fetch(u, { credentials: "include" }); return { text: await r.text(), url: r.url }; }
      catch (e) { return { text: "", url: "" }; }
    },
    args: [url]
  });
  return (results && results[0] && results[0].result) || { text: "", url: "" };
}

async function rpcInMainWorld(tabId, rpcid, payload, sourcePath, tl, at) {
  const results = await chrome.scripting.executeScript({
    target: { tabId }, world: "MAIN",
    func: async (rpcid, payload, sourcePath, tl, at) => {
      const url = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sourcePath}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
      const body = new URLSearchParams({ "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]), "at": at });
      const r = await fetch(url, { method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" }, body: body.toString() });
      return await r.text();
    },
    args: [rpcid, payload, sourcePath, tl, at]
  });
  return (results && results[0] && results[0].result) || "";
}

async function rpcFallback(rpcid, payload, sourcePath, tl, at) {
  const url = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sourcePath}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
  const body = new URLSearchParams({ "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]), "at": at });
  const r = await fetch(url, { method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" }, body: body.toString() });
  return await r.text();
}

async function callRpc(tabId, rpcid, payload, sourcePath, tl, at) {
  if (tabId) {
    try { const r = await rpcInMainWorld(tabId, rpcid, payload, sourcePath, tl, at); if (r) return r; } catch (e) {}
  }
  return await rpcFallback(rpcid, payload, sourcePath, tl, at);
}

async function handleDowngrade(qrUrl, tabId, pageUrl, fullUrl, pageTl, pageDsh, pageAt) {
  let targetUrl = fullUrl || qrUrl;
  let at = pageAt || "", dsh = pageDsh || "", tl = pageTl || "";

  if (targetUrl.includes("g.co/verify/") || targetUrl.includes("g.co/")) {
    if (tabId) {
      const resolved = await resolveInMainWorld(tabId, targetUrl);
      if (resolved && resolved.includes("accounts.google.com")) targetUrl = resolved;
    }
    if (!targetUrl.includes("accounts.google.com")) {
      const tabResolved = await resolveViaTab(qrUrl);
      if (tabResolved && tabResolved.includes("accounts.google.com")) targetUrl = tabResolved;
    }
    if (!targetUrl.includes("accounts.google.com")) {
      targetUrl = await resolveShortUrl(qrUrl);
    }
  }

  try {
    const tu = new URL(targetUrl);
    if (!tl) { const p = tu.searchParams.get("tl"); if (p) tl = p; }
    if (!dsh) { const p = tu.searchParams.get("dsh"); if (p) dsh = p; }
  } catch (e) {}

  if ((!tl || !dsh) && pageUrl) {
    try {
      const u = new URL(pageUrl);
      if (!tl) { const t = u.searchParams.get("tl"); if (t) tl = t; }
      if (!dsh) { const d = u.searchParams.get("dsh"); if (d) dsh = d; }
      if (!tl) { const cont = u.searchParams.get("continue") || ""; const cm = cont.match(/[?&]tl=([^&]+)/); if (cm) tl = decodeURIComponent(cm[1]); }
    } catch (e) {}
  }

  if (tabId && targetUrl.includes("accounts.google.com")) {
    try {
      const result = await fetchInMainWorld(tabId, targetUrl);
      if (result.text) {
        const ex = extractParams(result.text, result.url || targetUrl);
        if (!at && ex.at) at = ex.at;
        if (!dsh && ex.dsh) dsh = ex.dsh;
        if (!tl && ex.tl) tl = ex.tl;
      }
    } catch (e) {}
  }

  if (!at || !dsh || !tl) {
    try {
      const resp = await fetch(targetUrl, { credentials: "include" });
      const html = await resp.text();
      const ex = extractParams(html, targetUrl);
      if (!at && ex.at) at = ex.at;
      if (!dsh && ex.dsh) dsh = ex.dsh;
      if (!tl && ex.tl) tl = ex.tl;
    } catch (e) {}
  }

  if ((!at || !dsh || !tl) && tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId }, world: "MAIN",
        func: () => ({ html: document.documentElement.innerHTML, url: location.href })
      });
      if (results && results[0] && results[0].result) {
        const { html, url } = results[0].result;
        const ex = extractParams(html, url);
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
    throw new Error("未能提取: " + missing.join(" / ") + "（已尝试 MAIN world / 隐藏标签页 / SW fetch / 页面提取）");
  }

  await callRpc(tabId, "MypxBd", [tl, dsh, false, null, null, false, null, null, "browser"], "%2Fdevicephoneverification%2Finitiate", tl, at);

  const consentUrl = `https://accounts.google.com/devicephoneverification/consent?flow=browser&plt&dsh=${encodeURIComponent(dsh)}&hl=en&tl=${encodeURIComponent(tl)}`;
  let rid = "";

  if (tabId) {
    try {
      const result = await fetchInMainWorld(tabId, consentUrl);
      const m = result.text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
      if (m) rid = m[0];
    } catch (e) {}
  }
  if (!rid) {
    const consentResp = await fetch(consentUrl, { credentials: "include" });
    const consentHtml = await consentResp.text();
    const m = consentHtml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    if (!m) throw new Error("未能从 consent 页提取 UUID");
    rid = m[0];
  }

  const ydResp = await callRpc(tabId, "YDtwf", [null, rid, dsh, 7, null, tl, false], "%2Fdevicephoneverification%2Fmodacintro", tl, at);
  return { ok: true, rid, ydResp };
}