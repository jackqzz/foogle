#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { config, ensureRuntimeDirs } from '../src/config.js';
import { openProfile } from '../src/browser.js';
import { loginGoogle } from '../src/google/login.js';
import { probeLogin } from '../src/google/session.js';
import { idForEmail, profileDirFor } from '../src/store.js';
import { decodeKey } from '../src/totp.js';
import { writeJsonAtomic } from '../src/util/fsx.js';

const args = process.argv.slice(2);
if (args.includes('--help') || (!args.includes('--stdin') && !args.some(arg => arg.startsWith('--account=')))) {
  console.log(`Sidecar login + TOTP\n\nUsage:\n  node lite/sidecar-login.mjs --stdin [--browser=chrome|edge] [--close]\n  node lite/sidecar-login.mjs --account=C:\\path\\account.json [--browser=chrome|edge] [--close]\n\nInput JSON fields: email, password, totp, recoveryEmail (optional), proxy (optional).\nA pipe-delimited account line is also accepted on stdin.\nBrowser profile and login state persist locally. The browser stays open by default.`);
  process.exit(0);
}

function option(name, fallback) {
  const value = args.find(arg => arg.startsWith(`--${name}=`));
  return value ? value.slice(name.length + 3) : fallback;
}

async function readAccount() {
  let raw;
  const file = option('account', '');
  if (file) raw = fs.readFileSync(path.resolve(file), 'utf8');
  else {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
  }
  raw = raw.replace(/^\uFEFF/, '').trim();
  let account;
  if (raw.startsWith('{')) {
    try { account = JSON.parse(raw); } catch { throw new Error('账号 JSON 格式错误'); }
  }
  else {
    const [email, password, recoveryEmail, totp] = raw.split('|');
    account = { email, password, recoveryEmail, totp };
  }
  account.email = String(account.email || '').trim().toLowerCase();
  account.password = String(account.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account.email)) throw new Error('输入中需要有效邮箱');
  if (!account.password) throw new Error('输入中需要密码');
  if (account.totp) decodeKey(account.totp);
  return { ...account, id: idForEmail(account.email) };
}

let session;
let account;
let exitCode = 1;
try {
  account = await readAccount();
  const browser = option('browser', 'chrome');
  if (!['chrome', 'edge'].includes(browser)) throw new Error('browser 参数使用 chrome 或 edge');
  const timeoutMs = Number(option('timeout', '45000'));
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) throw new Error('timeout 参数范围为 1000..300000 毫秒');

  config.browserMode = browser === 'edge' ? 'edge' : 'sidecar';
  // Separate browser engines and the existing server's profiles to prevent singleton/profile collisions.
  config.profilesDir = path.join(config.profilesDir, `lite-${browser}`);
  config.headless = false;
  config.cdp = { ...config.cdp, enabled: false };
  config.login = { ...config.login, stepTimeoutMs: timeoutMs, challengeWaitMs: 60000,
    qrDowngrade: { ...config.login?.qrDowngrade, enabled: false } };
  config.sms = { ...config.sms, enabled: false };
  ensureRuntimeDirs();

  session = await openProfile(account, { browserMode: config.browserMode, headless: false, stealth: true });
  console.log(JSON.stringify({ event: 'browser_ready', browser: session.kind, port: session.sidecarPort,
    profile: profileDirFor(account), fingerprintInjection: session.stealth }));

  const outcome = await loginGoogle(account, session.page, session.context, { skipSms: true, stepTimeoutMs: timeoutMs });
  let verified = false;
  let verifiedEmail = '';
  if (outcome.ok) {
    const probe = await probeLogin(session.page, session.context, { navigate: true });
    verifiedEmail = String(probe.email || '').toLowerCase();
    verified = probe.loggedIn === true && verifiedEmail === account.email;
  }
  const current = new URL(session.page.url());
  const summary = {
    email: account.email,
    ok: verified,
    state: outcome.ok && !verified ? 'verification_pending' : outcome.state,
    detail: outcome.detail,
    verifiedEmail,
    browser: session.kind,
    sidecarPort: session.sidecarPort,
    origin: current.origin,
    pathname: current.pathname,
    profile: profileDirFor(account),
    browserKeptOpen: !args.includes('--close'),
    checkedAt: new Date().toISOString()
  };
  const resultFile = path.resolve(config.dataDir, 'lite-results', `${account.id}.json`);
  writeJsonAtomic(resultFile, summary);
  console.log(JSON.stringify({ event: 'login_result', ...summary, resultFile }, null, 2));
  exitCode = verified ? 0 : 2;
} catch (error) {
  const text = String(error?.message || '登录执行出错');
  const redacted = [account?.password, account?.totp].filter(Boolean).reduce((message, secret) => message.split(secret).join('[redacted]'), text);
  console.error(JSON.stringify({ event: 'error', message: redacted }));
} finally {
  if (session && args.includes('--close')) await session.close().catch(() => {});
  // Exiting disconnects the automation client. The independent browser keeps its profile and window.
  process.exit(exitCode);
}
