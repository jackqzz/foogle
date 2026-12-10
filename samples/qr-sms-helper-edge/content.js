/**
 * Google QR SMS Auto - Content Script v2.4
 * Based on: https://github.com/havenicec/google-qr-sms-helper (MIT License, Copyright (c) 2026 havenicec)
 * v2.4: Send pre-extracted params to background, improved URL resolution
 */
(() => {
  const isCloudConsole = location.hostname === "console.cloud.google.com";
  const isQrPage = location.pathname.includes("/challenge/iap/qrcode");
  const isSelectionPage = location.pathname.includes("/uplevelingstep/selection") || location.pathname.includes("/challenge/iap");

  if (!isCloudConsole && !isQrPage && !isSelectionPage) return;

  const panel = document.createElement("div");
  panel.style.cssText = "position:fixed;bottom:20px;right:20px;z-index:2147483647;background:linear-gradient(135deg,#1a73e8,#1557b0);color:#fff;padding:14px 16px;border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,0.3);font-family:system-ui,-apple-system,sans-serif;font-size:13px;display:flex;flex-direction:column;gap:8px;min-width:260px;max-width:340px;";

  const title = document.createElement("div");
  title.style.cssText = "font-weight:700;font-size:14px;display:flex;justify-content:space-between;align-items:center;";
  title.textContent = "\u26A1 Google \u9A8C\u8BC1\u964D\u7EA7\u52A9\u624B v2.4";
  panel.appendChild(title);

  const statusEl = document.createElement("div");
  statusEl.style.cssText = "font-size:12px;color:#e8f0fe;word-break:break-word;line-height:1.45;";
  panel.appendChild(statusEl);

  const btn = document.createElement("button");
  btn.style.cssText = "background:#fff;color:#1a73e8;border:none;padding:8px 12px;border-radius:6px;font-weight:600;cursor:pointer;font-size:13px;transition:opacity 0.2s;";
  panel.appendChild(btn);

  document.body.appendChild(panel);

  if (isCloudConsole) {
    let shellClicked = false, verifyClicked = false;
    statusEl.textContent = "\uD83D\uDD04 \u6B63\u5728\u81EA\u52A8\u68C0\u6D4B Cloud Shell Verify \u5F39\u7A97...";
    btn.textContent = "\u624B\u52A8\u89E6\u53D1 Cloud Shell Verify";

    function findVerifyButton() {
      for (const el of document.querySelectorAll("button, a, [role='button']")) {
        const t = (el.textContent || "").trim();
        if (t === "Verify" || t === "\u9A8C\u8BC1" || t === "Verify account" || t === "\u9A8C\u8BC1\u8D26\u53F7") return el;
      }
      return null;
    }

    function findCloudShellButton() {
      return document.querySelector('button[aria-label*="Cloud Shell"], button[mattooltip*="Cloud Shell"], [id*="cloudshell-toggle"], [data-prober*="cloudshell"], button[aria-label*="\u6FC0\u6D3B Cloud Shell"], button[aria-label*="Activate Cloud Shell"]');
    }

    function tryTrigger(forceShell) {
      const vb = findVerifyButton();
      if (vb && !verifyClicked) { verifyClicked = true; statusEl.textContent = "\u2705 \u68C0\u6D4B\u5230 Verify\uFF0C\u81EA\u52A8\u70B9\u51FB..."; vb.click(); return true; }
      const sb = findCloudShellButton();
      if (sb && (!shellClicked || forceShell)) { shellClicked = true; sb.click(); statusEl.textContent = "\u2705 \u5DF2\u70B9 Cloud Shell\uFF0C\u7B49\u5F85 Verify..."; }
      return false;
    }

    btn.onclick = () => { verifyClicked = false; tryTrigger(true); };
    const t = setInterval(() => { if (tryTrigger(false)) clearInterval(t); }, 1000);
    setTimeout(() => { if (!verifyClicked) tryTrigger(true); }, 5000);
  }

  else if (isQrPage) {
    let isRunning = false;
    statusEl.textContent = "\uD83D\uDD04 \u7B49\u5F85\u4E8C\u7EF4\u7801\u6E32\u67D3\u5E76\u81EA\u52A8\u6267\u884C [3,null,4] \u964D\u7EA7\u6CE8\u5165...";
    btn.textContent = "\u26A1 \u91CD\u8BD5\u4E00\u952E\u964D\u7EA7";
    btn.onclick = () => runDowngrade(true);

    let retryCount = 0;
    const qrTimer = setInterval(async () => {
      if (isRunning) return;
      retryCount++;
      try {
        const qrUrl = await extractQrUrlFromPage();
        if (qrUrl) { isRunning = true; clearInterval(qrTimer); runDowngrade(false, qrUrl); }
      } catch (e) {
        if (retryCount % 3 === 0) statusEl.textContent = "\u23F3 \u7B49\u5F85\u4E8C\u7EF4\u7801\u52A0\u8F7D (" + retryCount + "s)...";
      }
    }, 900);
  }

  else if (isSelectionPage) {
    let optionSelected = false;
    statusEl.textContent = "\uD83D\uDD04 \u81EA\u52A8\u9009\u62E9\u300C\u77ED\u4FE1 (SMS)\u300D...";
    btn.textContent = "\u81EA\u52A8\u52FE\u9009\u77ED\u4FE1\u5E76\u4E0B\u4E00\u6B65";

    function autoSelectSms() {
      const phoneInput = document.querySelector('input[type="tel"], input[autocomplete="tel"], input[name*="phone" i], input[id*="phone" i]');
      if (phoneInput && phoneInput.offsetParent !== null) {
        statusEl.textContent = "\uD83C\uDF89 \u5DF2\u5F39\u51FA\u77ED\u4FE1\u624B\u673A\u53F7\u8F93\u5165\u6846\uFF01";
        btn.style.display = "none";
        phoneInput.focus();
        return true;
      }
      if (optionSelected) return false;
      const radios = Array.from(document.querySelectorAll('input[type="radio"], [role="radio"], [data-value]'));
      let smsTarget = null;
      for (const r of radios) {
        const ct = (r.closest("label, li, div")?.textContent || r.getAttribute("aria-label") || "").toLowerCase();
        if (ct.includes("text message") || ct.includes("sms") || ct.includes("\u77ED\u4FE1") || ct.includes("\u6587\u5B57\u8A0A\u606F")) { smsTarget = r; break; }
      }
      if (!smsTarget && radios.length > 0) smsTarget = radios[0];
      if (smsTarget) {
        optionSelected = true;
        smsTarget.click();
        const pl = smsTarget.closest("label, [role='radio']");
        if (pl && pl !== smsTarget) pl.click();
        statusEl.textContent = "\u2705 \u5DF2\u52FE\u9009 SMS\uFF0C\u6B63\u5728\u70B9\u4E0B\u4E00\u6B65...";
        setTimeout(() => {
          const nb = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).find(b => {
            const t = (b.textContent || b.value || "").trim().toLowerCase();
            return t === "next" || t === "\u4E0B\u4E00\u6B65" || t === "\u7EE7\u7EED" || t === "continue" || t === "send" || t === "\u53D1\u9001";
          });
          if (nb) nb.click();
        }, 600);
      }
      return false;
    }

    btn.onclick = () => { optionSelected = false; autoSelectSms(); };
    const st = setInterval(() => { if (autoSelectSms()) clearInterval(st); }, 800);
  }

  function extractPageParams() {
    const html = document.documentElement.innerHTML;
    let at = "", dsh = "", tl = "";

    const atM = html.match(/"SNlM0e"\s*:\s*"([^"]+)"/) || html.match(/SNlM0e\\x22:\\x22([^\\]+)/);
    if (atM) at = atM[1];

    const dshM = html.match(/"Qzxixc"\s*:\s*"([^"]+)"/) || html.match(/Qzxixc\\x22:\\x22([^\\]+)/) || html.match(/dsh=([A-Za-z0-9_.-]{10,})/);
    if (dshM) dsh = dshM[1];

    const tlM = html.match(/"tl"\s*:\s*"([^"]{5,})"/) || html.match(/tl\\x22:\\x22([^\\]{5,}?)\\x22/) || html.match(/ADG-[A-Za-z0-9_-]+/);
    if (tlM) tl = tlM[1] || tlM[0];

    if (!tl) { const m = html.match(/tl=([A-Za-z0-9_.-]{5,})/); if (m) tl = m[1]; }

    try {
      const u = new URL(location.href);
      if (!tl) { const t = u.searchParams.get("tl"); if (t) tl = t; }
      if (!dsh) { const d = u.searchParams.get("dsh"); if (d) dsh = d; }
      if (!tl) {
        const cont = u.searchParams.get("continue") || "";
        const cm = cont.match(/[?&]tl=([^&]+)/);
        if (cm) tl = decodeURIComponent(cm[1]);
      }
    } catch (e) {}

    return { at, dsh, tl };
  }

  async function extractQrUrlFromPage() {
    if ("BarcodeDetector" in window) {
      const detector = new BarcodeDetector({ formats: ["qr_code"] });
      for (const el of document.querySelectorAll("img, canvas")) {
        try {
          if (el.clientWidth > 80 && el.clientHeight > 80) {
            const c = document.createElement("canvas");
            c.width = el.naturalWidth || el.clientWidth || 300;
            c.height = el.naturalHeight || el.clientHeight || 300;
            const ctx = c.getContext("2d");
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(el, 0, 0, c.width, c.height);
            const codes = await detector.detect(c);
            if (codes && codes.length > 0 && codes[0].rawValue) return codes[0].rawValue;
          }
        } catch (e) {}
      }
    }
    const bodyText = document.body.innerText || "";
    const sm = bodyText.match(/g\.co\/verify\/[A-Za-z0-9_-]+/);
    if (sm) return "https://" + sm[0];
    const html = document.documentElement.innerHTML;
    const hm = html.match(/https:\/\/accounts\.google\.com\/devicephoneverification\/begin\?[^"'\s<>]+/);
    if (hm) return hm[0].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&");
    const qrEl = document.querySelector("[data-qr-url], [data-url]");
    if (qrEl) {
      const u = qrEl.getAttribute("data-qr-url") || qrEl.getAttribute("data-url");
      if (u && (u.includes("g.co") || u.includes("devicephoneverification"))) return u;
    }
    throw new Error("\u672A\u80FD\u8BC6\u522B\u4E8C\u7EF4\u7801");
  }

  async function runDowngrade(isManual, preExtractedUrl) {
    try {
      btn.disabled = true;
      btn.textContent = "\u6B63\u5728\u8BC6\u522B\u5E76\u6CE8\u5165...";
      const qrUrl = preExtractedUrl || (await extractQrUrlFromPage());

      let fullUrl = "";
      const html = document.documentElement.innerHTML;
      const hm = html.match(/https:\/\/accounts\.google\.com\/devicephoneverification\/begin\?[^"'\s<>]+/);
      if (hm) fullUrl = hm[0].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&");

      const pageParams = extractPageParams();
      statusEl.textContent = "\u2705 \u5DF2\u8BC6\u522B\u4E8C\u7EF4\u7801\uFF0C\u6B63\u5728\u540E\u53F0\u6CE8\u5165 [3,null,4]...";

      const res = await chrome.runtime.sendMessage({
        action: "downgradeQr",
        qrUrl,
        fullUrl,
        pageUrl: location.href,
        pageTl: pageParams.tl,
        pageDsh: pageParams.dsh,
        pageAt: pageParams.at
      });

      if (!res || !res.ok) throw new Error(res ? res.error : "\u540E\u53F0\u8BF7\u6C42\u5931\u8D25");

      const hasMarker = typeof res.ydResp === "string" && res.ydResp.includes("[3,null,4]");
      if (!hasMarker) {
        statusEl.textContent = "\u26A0\uFE0F \u670D\u52A1\u7AEF\u8FD4\u56DE\u672A\u5305\u542B [3,null,4]\uFF0C\u5C1D\u8BD5\u7EE7\u7EED\u8DF3\u8F6C...";
      } else {
        statusEl.textContent = "\u2705 [3,null,4] \u6CE8\u5165\u6210\u529F\uFF01\u6B63\u5728\u8DF3\u8F6C...";
      }

      const params = new URLSearchParams(location.search);
      let cont = params.get("continue") || "";
      let targetUrl = "";
      if (cont && cont.startsWith("https://accounts.google.com/uplevelingstep/")) {
        cont = cont.replace(/&idv_xdevice=[^&]*/g, "");
        targetUrl = cont + "&idv_xdevice=1";
      } else {
        targetUrl = location.href.replace("/challenge/iap/qrcode", "/challenge/iap");
        targetUrl = targetUrl.replace(/&idv_xdevice=[^&]*/g, "") + "&idv_xdevice=1";
      }
      location.replace(targetUrl);
    } catch (e) {
      statusEl.innerHTML = "\u274C Error: " + e.message;
      btn.disabled = false;
      btn.textContent = "\u91CD\u8BD5\u4E00\u952E\u964D\u7EA7";
    }
  }
})();