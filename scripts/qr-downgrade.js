/**
 * 命令行降级：把 Google 二维码挑战打回短信验证。
 *
 *   node scripts/qr-downgrade.js --email a@b.com           # 用账号自己的 profile 开窗口并降级
 *   node scripts/qr-downgrade.js --attach 127.0.0.1:9222   # 接管已开着调试端口的浏览器，挑 accounts.google.com 页
 *   node scripts/qr-downgrade.js --attach ... --url <QR页> # 指定页面地址
 *   node scripts/qr-downgrade.js --flow "<g.co/verify 或 begin URL>" --qr "<当前 QR 页 URL>"
 *                                                          # 纯 HTTP：只要 cookie 已经在某处，不启浏览器
 *
 * --flow 走 runDowngradeFlow（需要先有登录 cookie，用 --cookie 传，否则匿名必然失败），
 * 适合塞进已有脚本；--email / --attach 走完整页面流程（推荐）。
 */

import { loadPlaywright } from '../src/pw.js';
import { downgradeQr, runDowngradeFlow, IPAD_MINI_UA } from '../src/google/qr-downgrade.js';
import { getAccount } from '../src/store.js';
import { idForEmail } from '../src/store.js';
import { openProfile, closeSession } from '../src/browser.js';
import { logger } from '../src/util/log.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    out[k] = v;
  }
  return out;
}

function normalizeEndpoint(v) {
  if (!v) return '';
  const s = String(v);
  if (s === true) return 'http://127.0.0.1:9222';
  return /^https?:\/\//.test(s) ? s : `http://${s}`;
}

async function withAttached(endpoint, url, fn) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
  const contexts = browser.contexts();
  if (!contexts.length) throw new Error('连上了但没有任何 browser context');
  const context = contexts[0];
  let page = context
    .pages()
    .find((p) => /accounts\.google\.com/.test(p.url()) && /qrcode/i.test(p.url()));
  if (!page) page = context.pages().find((p) => /accounts\.google\.com/.test(p.url()));
  if (!page && url) page = await context.newPage();
  if (!page) throw new Error('没找到 accounts.google.com 页面，也没有用 --url 指定');
  if (url && page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.bringToFront().catch(() => {});
  return fn(page, context);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // 纯 HTTP 通道
  if (args.flow) {
    const pw = await loadPlaywright();
    const requestFactory = pw.request || pw.chromium?.request;
    const request = await requestFactory.newContext({
      extraHTTPHeaders: {
        'user-agent': IPAD_MINI_UA,
        ...(args.cookie ? { cookie: String(args.cookie) } : {})
      }
    });
    try {
      const origin = args.origin ? String(args.origin) : 'https://accounts.google.com';
      const r = await runDowngradeFlow({
        request,
        origin,
        qrUrl: String(args.flow),
        log: (m) => logger.dim(`  ${m}`)
      });
      logger.ok(`降级=${r.downgraded} rid=${r.rid}`);
      if (r.downgraded && args.qr) {
        const { computeNextUrl } = await import('../src/google/qr-downgrade.js');
        logger.step(`打开 ${computeNextUrl(String(args.qr))}`);
      }
      console.log(JSON.stringify({ downgraded: r.downgraded, rid: r.rid, ydStatus: r.ydStatus }, null, 2));
      process.exit(r.downgraded ? 0 : 2);
    } finally {
      await request.dispose().catch(() => {});
    }
  }

  // 账号 profile
  if (args.email) {
    const id = idForEmail(String(args.email));
    const account = getAccount(id);
    if (!account) throw new Error(`store 里没有 ${args.email}`);
    logger.step(`打开 ${account.email} 的 profile`);

    /* 这一处刻意不传 requireProxy:false，与 fp-audit / selftest 那两处不同：
     * 这里开的是账号自己的 profile（带已登录的 Google cookie），随后 downgradeQr() 会真的向
     * accounts.google.com 发起降级请求并可能 finalize 落地状态 —— 属于 proxy-policy 里
     * 'qrdowngrade' 那一档「会提交凭据/改动账号状态」的动作。在无代理的账号上网开豁免，
     * 等于让真实登录流量从本机出口 IP 走、多号共用同一出口，正是 requireForLogin 要拦的事。
     * 所以闸门保留，只把「被拦下来该怎么办」写清楚：原来只有一行策略原因，
     * 运脚本的人得自己去翻 browser/proxy-plan 才知道该配代理。 */
    let session;
    try {
      session = await openProfile(account);
    } catch (e) {
      const hasProxy = account.proxy != null && String(account.proxy).trim() !== '';
      if (hasProxy) throw e; // 有代理但仍被拒：是代理串解析/认证策略问题，原样抛出，别用「配代理」误导
      throw new Error(
        `${e.message}\n` +
          `  qr-downgrade --email 走的是真实账号流程（用 profile 里的登录态向 accounts.google.com 提交降级请求），\n` +
          `  不会豁免代理闸门。\n` +
          `  处理办法（任选其一）：\n` +
          `    1) 给该账号配代理后重试：data/db.json → accounts[] 里对应账号的 proxy 字段，\n` +
          `       形如 http://host:port / socks5://user:pass@host:port；\n` +
          `    2) 用已经带代理的现成浏览器：node scripts/qr-downgrade.js --attach 127.0.0.1:9222；\n` +
          `    3) 只想走纯 HTTP 侧通道且已有 cookie：--flow <g.co/verify URL> --cookie "<Cookie: ...>"（不启浏览器，不过闸门）。`
      );
    }
    try {
      const r = await downgradeQr(session.page, session.context, account, {
        transport: args.stage ? (String(args.stage).toLowerCase() === 'l0' ? 'http' : String(args.stage).toLowerCase() === 'l1' ? 'browser' : 'auto') : undefined
      });
      logger.ok(`结果: ${r.detail}`);
      console.log(JSON.stringify({ ...r, finalize: undefined }, null, 2));
      if (r.finalize) await r.finalize().catch(() => {});
      process.exit(r.ok ? 0 : 2);
    } finally {
      if (!args.keep) await closeSession(account.id).catch(() => {});
    }
  }

  // attach 现成浏览器
  const endpoint = normalizeEndpoint(args.attach);
  if (endpoint) {
    const transport = args.stage ? (String(args.stage).toLowerCase() === 'l0' ? 'http' : String(args.stage).toLowerCase() === 'l1' ? 'browser' : 'auto') : 'auto';
    const r = await withAttached(endpoint, args.url, async (page, context) => {
      logger.step(`当前页 ${page.url().slice(0, 110)}`);
      return downgradeQr(page, context, {}, {
        ua: args.ua ? String(args.ua) : undefined,
        transport,
        smsOpenUa: args.sms ? String(args.sms) : undefined,
        holdEnvUntil: args.hold ? String(args.hold) : undefined
      });
    });
    logger.ok(`结果: ${r.detail}${r.rid ? ` rid=${r.rid}` : ''}`);
    console.log(JSON.stringify({ ...r, finalize: undefined }, null, 2));
    if (r.finalize) await r.finalize().catch(() => {});
    process.exit(r.ok ? 0 : 2);
  }

  console.log(`用法:
  node scripts/qr-downgrade.js --email <账号邮箱> [--stage l0|l1|auto] [--keep]
  node scripts/qr-downgrade.js --attach [host:port|http://host:port] [--url <页面>] [--stage l0|l1|auto] [--sms auto|desktop|mobile] [--hold verifyEnd|navigate]
  node scripts/qr-downgrade.js --flow <g.co/verify 或 begin URL> [--cookie "<Cookie: ...>"] [--origin URL]

  --stage l0  只用 HTTP 侧通道（context.request，无 JS 指纹面）
  --stage l1  只用浏览器内通道（CDP UA override + 页面 XHR）
  --stage auto  L0 → L1 自动兜底（默认）
  --sms       降级成功后用什么身份打开短信页（默认 auto：先桌面，被弹回再转移动端）`);
  process.exit(1);
}

main().catch((e) => {
  logger.warn(`失败: ${e.message}`);
  process.exit(1);
});
