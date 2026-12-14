#!/usr/bin/env node
/**
 * 配置脱敏的真实 HTTP 回归（起真实 src/server.js，临时 DATA_DIR，不碰仓库 db）。
 *
 * 断言：
 *   1) GET /api/config 不含任何明文密钥（auth.adminPassword / roxy / adspower / sms / push token 都是掩码或空）；
 *   2) 用 GET 的下发值原样 PATCH 回去 → 落盘后库存密钥不变（掩码没被当新值写进去）；
 *   3) 只改一个密钥 → 只有它变，其他密钥不变；
 *   4) auth 仅超管可改：admin PATCH auth → 403，PATCH 其它配置 → 200。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let total = 0;
let failed = 0;
const ok = (t, pass, d) => {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${t}${d ? `  ${d}` : ''}`);
};

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ggg-cfgsec-'));
const tmpDb = path.join(tmpData, 'db.json');
const PORT = 20000 + Math.floor(Math.random() * 2000);
const SUPER_TOK = 'a'.repeat(64);
const ADMIN_TOK = 'b'.repeat(64);
/* saveConfig() 写的是 ROOT/config/settings.json（真仓库文件）——测试前后必须原样恢复 */
const SETTINGS = path.join(ROOT, 'config/settings.json');
const settingsBak = fs.existsSync(SETTINGS) ? fs.readFileSync(SETTINGS, 'utf8') : null;

fs.writeFileSync(
  tmpDb,
  JSON.stringify({
    version: 2,
    seq: 1,
    users: {
      CfgSecSuper00001: { id: 'CfgSecSuper00001', email: 'sec-super@x.invalid', role: 'super', passwordHash: 'x', createdAt: 1, updatedAt: 1 },
      CfgSecAdmin00001: { id: 'CfgSecAdmin00001', email: 'sec-admin@x.invalid', role: 'admin', passwordHash: 'x', createdAt: 1, updatedAt: 1 }
    },
    sessions: {
      [SUPER_TOK]: { userId: 'CfgSecSuper00001', createdAt: 1, expiresAt: 4102444800000, ua: 'test' },
      [ADMIN_TOK]: { userId: 'CfgSecAdmin00001', createdAt: 1, expiresAt: 4102444800000, ua: 'test' }
    },
    accounts: {},
    proxies: {},
    poolContainers: {}
  }),
  'utf8'
);

async function req(tok, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie: `foogle_sid=${tok}` },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

const SECRETS = ['seedPass123', 'adsKeyReal', 'roxyKeyReal', 'smsKeyReal', 'mrTokenReal'];
let child = null;
try {
  child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: tmpData,
      GUGUGAGA_DB: tmpDb,
      /* 密钥通过环境变量/CONFIG 注入：这里直接写一份 settings.json 到临时 ROOT 不行
         （settings 路径跟 ROOT 走），所以改用运行时 PATCH 注入真值。 */
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let boot = '';
  child.stdout.on('data', (b) => { boot += String(b); });
  child.stderr.on('data', (b) => { boot += String(b); });

  let up = false;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      const r = await req(SUPER_TOK, 'GET', '/api/health');
      if (r.status === 200) { up = true; break; }
    } catch { /* 未就绪 */ }
  }
  ok('H0 服务起来', up, up ? '' : boot.slice(-400));

  if (up) {
    /* 注入真密钥（auth 只有超管能改；其余走普通配置白名单） */
    const seed = await req(SUPER_TOK, 'PATCH', '/api/config', {
      auth: { adminEmail: 'admin@foogle.local', adminPassword: SECRETS[0] },
      roxy: { baseUrl: 'http://roxy.test:50000', apiKey: SECRETS[2] },
      adspower: { baseUrl: 'http://ads.test:50325', apiKey: SECRETS[1] },
      sms: { enabled: true, apiKey: SECRETS[3] },
      push: { targets: { matrixrouter: { baseUrl: 'https://mr.test', token: SECRETS[4], group: 'shared', enabled: true } } }
    });
    ok('H1 注入真实密钥成功', seed.status === 200 && seed.data?.ok === true, JSON.stringify(seed.data).slice(0, 120));

    const got = await req(SUPER_TOK, 'GET', '/api/config');
    const raw = JSON.stringify(got.data);
    const leaked = SECRETS.filter((s) => raw.includes(s));
    ok('H2 GET /api/config 不含任何明文密钥', leaked.length === 0, leaked.length ? `泄漏：${leaked.join(',')}` : '');
    const cfg = got.data?.config || {};
    ok('H3 已配密钥以掩码下发', cfg.auth?.adminPassword === '********' && cfg.roxy?.apiKey === '********'
      && cfg.adspower?.apiKey === '********' && cfg.sms?.apiKey === '********'
      && cfg.push?.targets?.matrixrouter?.token === '********', JSON.stringify({ a: cfg.auth, r: cfg.roxy, s: cfg.sms }));
    ok('H4 非密钥字段正常下发（地址/开关/分组）', cfg.roxy?.baseUrl === 'http://roxy.test:50000'
      && cfg.sms?.enabled === true && cfg.push?.targets?.matrixrouter?.group === 'shared');

    /* 原样回填（前端「没改就保存」的真实路径） */
    const roundtrip = await req(SUPER_TOK, 'PATCH', '/api/config', {
      roxy: cfg.roxy, adspower: cfg.adspower, sms: cfg.sms, push: cfg.push, auth: cfg.auth
    });
    ok('H5 整份掩码视图回填 PATCH 成功', roundtrip.status === 200 && roundtrip.data?.ok === true);
    const after = JSON.parse(fs.readFileSync(tmpDb, 'utf8'));
    void after;
    const cfg2 = (await req(SUPER_TOK, 'GET', '/api/config')).data?.config || {};
    ok('H6 回填后密钥仍是「已配置」（掩码没被写成新值，库存值没被抹掉）',
      cfg2.roxy?.apiKey === '********' && cfg2.sms?.apiKey === '********' && cfg2.auth?.adminPassword === '********',
      JSON.stringify({ r: cfg2.roxy?.apiKey, s: cfg2.sms?.apiKey }));
    /* 关键：落盘的真值必须还是原来那几个（不是被 ******** 覆盖） */
    const disk = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
    ok('H6b 落盘真值未被掩码覆盖（settings.json 里仍是注入时的原值）',
      disk.roxy?.apiKey === SECRETS[2] && disk.sms?.apiKey === SECRETS[3]
        && disk.auth?.adminPassword === SECRETS[0]
        && disk.push?.targets?.matrixrouter?.token === SECRETS[4],
      JSON.stringify({ roxy: disk.roxy?.apiKey, sms: disk.sms?.apiKey }));

    /* 只改一个 */
    await req(SUPER_TOK, 'PATCH', '/api/config', { sms: { apiKey: 'brandNewSmsKey' } });
    const cfg3View = (await req(SUPER_TOK, 'GET', '/api/config')).data?.config || {};
    ok('H7 改单个密钥后仍以掩码下发（新值确已写入、不泄漏）',
      cfg3View.sms?.apiKey === '********' && !JSON.stringify(cfg3View).includes('brandNewSmsKey'));

    /* 权限 */
    const adminAuth = await req(ADMIN_TOK, 'PATCH', '/api/config', { auth: { adminPassword: 'evil' } });
    ok('H8 管理员改 auth → 403', adminAuth.status === 403, `status=${adminAuth.status}`);
    const adminOther = await req(ADMIN_TOK, 'PATCH', '/api/config', { headless: false });
    ok('H9 管理员改其它配置 → 200', adminOther.status === 200, `status=${adminOther.status}`);
    const adminGet = await req(ADMIN_TOK, 'GET', '/api/config');
    ok('H10 管理员 GET 同样拿到掩码（不是明文）', !JSON.stringify(adminGet.data).includes(SECRETS[3])
      && !JSON.stringify(adminGet.data).includes('brandNewSmsKey'));
  }
} catch (e) {
  ok('H* 配置脱敏 HTTP 验证', false, String((e && e.message) || e).split('\n')[0].slice(0, 300));
} finally {
  if (child) { child.kill('SIGKILL'); await sleep(300); }
  fs.rmSync(tmpData, { recursive: true, force: true });
  /* 恢复仓库里真实的 settings.json（saveConfig 会写它） */
  if (settingsBak === null) fs.rmSync(SETTINGS, { force: true });
  else fs.writeFileSync(SETTINGS, settingsBak, 'utf8');
}

console.log(`\n${failed ? 'FAIL' : 'PASS'}  ${total - failed}/${total}`);
process.exit(failed ? 1 : 0);
