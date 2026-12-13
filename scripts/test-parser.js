#!/usr/bin/env node
/**
 * 解析器 / 账号模型 / 迁移 / TOTP / 代理串 的单元自检。
 * 不联网、不起浏览器、不碰 data/db.json（走 GUGUGAGA_DB 临时库）。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseImportLine,
  parseImportText,
  splitTokens,
  normalizeToken,
  parseKeyValue,
  importAccounts,
  listAccounts,
  getAccount,
  stats,
  removeAccounts,
  migrateDb,
  idForEmail,
  normalizeTotpValue,
  DB_VERSION,
  defaultCapacity,
  setStatus,
  STATUS
} from '../src/store.js';
import { totp, base32Decode, secretFromUri } from '../src/totp.js';
import { parseProxy, toPlaywrightProxy } from '../src/proxy.js';

/* ---------- 临时库：绝不写 data/db.json ---------- */
const REAL_DB = path.resolve('data/db.json');
const realDbBefore = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugugaga-parser-'));
const DB_FILE = path.join(TMP_DIR, 'db.json');
process.env.GUGUGAGA_DB = DB_FILE;

function useDb(accounts = {}) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify({ version: DB_VERSION, seq: 1, accounts, proxies: {}, poolContainers: {} }), 'utf8');
}
function readDbFile() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return null;
  }
}
const byEmail = (email) => listAccounts().find((a) => a.email === email);

let pass = 0;
let fail = 0;

function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`\x1b[32m[PASS]\x1b[0m ${name}`);
  } catch (e) {
    fail++;
    console.log(`\x1b[31m[FAIL]\x1b[0m ${name} -> ${e.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`\x1b[32m[PASS]\x1b[0m ${name}`);
  } catch (e) {
    fail++;
    console.log(`\x1b[31m[FAIL]\x1b[0m ${name} -> ${e.message}`);
  }
}

/* ================================================================== *
 * 原有 20 条（全部保留）
 * ================================================================== */
console.log('=== 账号行解析 ===');
const cases = [
  ['a@gmail.com|pw1|JBSWY3DPEHPK3PXP|http://u:p@1.2.3.4:8080', { email: 'a@gmail.com', password: 'pw1', totp: 'JBSWY3DPEHPK3PXP', proxy: 'http://u:p@1.2.3.4:8080' }],
  ['b@gmail.com:pw2', { email: 'b@gmail.com', password: 'pw2' }],
  ['c@gmail.com----pw3----1.2.3.4:9000:usr:pwd', { email: 'c@gmail.com', password: 'pw3', proxy: '1.2.3.4:9000:usr:pwd' }],
  ['d@gmail.com,pw4,GEZDGNBVGY3TQOJQ,', { email: 'd@gmail.com', password: 'pw4', totp: 'GEZDGNBVGY3TQOJQ' }],
  ['e@gmail.com|pw5|socks5://1.1.1.1:1080', { email: 'e@gmail.com', password: 'pw5', proxy: 'socks5://1.1.1.1:1080' }],
  ['g@gmail.com', { email: 'g@gmail.com', password: '' }],
  ['h@gmail.com\tpw6\tJBSWY3DPEHPK3PXP', { email: 'h@gmail.com', password: 'pw6', totp: 'JBSWY3DPEHPK3PXP' }]
];

for (const [line, expect] of cases) {
  check(`解析 ${line}`, () => {
    const r = parseImportLine(line);
    assert.ok(r, '应解析出结果');
    for (const [k, v] of Object.entries(expect)) assert.strictEqual(r[k], v, `${k} 期望 ${v} 实际 ${r[k]}`);
  });
}

check('注释行被忽略', () => {
  assert.strictEqual(parseImportLine('# hello'), null);
  assert.strictEqual(parseImportLine('   '), null);
});

check('无邮箱行被忽略', () => {
  assert.strictEqual(parseImportLine('nothing-here'), null);
});

console.log('\n=== TOTP ===');
check('RFC6238 向量 T=59s (8位)', () => {
  assert.strictEqual(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { digits: 8, at: 59000 }), '94287082');
});
check('RFC6238 向量 T=1111111109s', () => {
  assert.strictEqual(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { digits: 8, at: 1111111109000 }), '07081804');
});
check('6 位输出格式', () => {
  const code = totp('JBSWY3DPEHPK3PXP');
  assert.match(code, /^\d{6}$/);
});
check('base32 解码', () => {
  assert.strictEqual(base32Decode('MZXW6===').toString('utf8'), 'foo');
});
check('otpauth URI 提取密钥', () => {
  assert.strictEqual(secretFromUri('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&issuer=g'), 'JBSWY3DPEHPK3PXP');
});

console.log('\n=== 代理串 ===');
const proxies = [
  ['http://u:p@1.2.3.4:8080', { protocol: 'http', host: '1.2.3.4', port: 8080, username: 'u', password: 'p' }],
  ['socks5://u:p@1.2.3.4:1080', { protocol: 'socks5', host: '1.2.3.4', port: 1080, username: 'u' }],
  ['1.2.3.4:8080', { protocol: 'http', host: '1.2.3.4', port: 8080, username: undefined }],
  ['1.2.3.4:8080:user:pass', { protocol: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pass' }],
  ['user:pass@1.2.3.4:8080', { protocol: 'http', host: '1.2.3.4', port: 8080, username: 'user' }]
];
for (const [raw, expect] of proxies) {
  check(`代理 ${raw}`, () => {
    const p = parseProxy(raw);
    assert.ok(p, '应解析成功');
    for (const [k, v] of Object.entries(expect)) assert.strictEqual(p[k], v, `${k} 期望 ${v} 实际 ${p[k]}`);
  });
}
check('Playwright proxy 结构', () => {
  const p = toPlaywrightProxy(parseProxy('http://u:p@1.2.3.4:8080'));
  assert.deepStrictEqual(p, { server: 'http://1.2.3.4:8080', username: 'u', password: 'p' });
});

/* ============================ 新增用例起点 ============================ */
const baseline = pass + fail;

/* ---------------------------- 2.1 分隔符矩阵 ---------------------------- */
console.log('\n=== 分隔符矩阵 ===');
check('实数据：----- / --- / -- 长短不一致', () => {
  const r = parseImportLine('a@gmail.com-----pw---null--JBSWY3DPEHPK3PXP');
  assert.strictEqual(r.email, 'a@gmail.com');
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP');
  assert.strictEqual(r.recovery, '', 'null 应被吃掉');
});

check('代理落在第 5 位也认', () => {
  const r = parseImportLine('b@gmail.com---pw2----null---null---1.2.3.4:8080');
  assert.strictEqual(r.email, 'b@gmail.com');
  assert.strictEqual(r.password, 'pw2');
  assert.strictEqual(r.proxy, '1.2.3.4:8080');
});

check('等号分隔（含空格与重复 =）', () => {
  const r = parseImportLine('c@gmail.com = pw3 = = 2fa = =');
  assert.strictEqual(r.email, 'c@gmail.com');
  assert.strictEqual(r.password, 'pw3');
  assert.strictEqual(r.totp, '', '裸键名 2fa 应被当噪声');
});

check('竖线 + 全角破折号 + 空占位混排', () => {
  const r = parseImportLine('d@gmail.com|||pw4|||—|||socks5://1.1.1.1:1080');
  assert.strictEqual(r.email, 'd@gmail.com');
  assert.strictEqual(r.password, 'pw4');
  assert.strictEqual(r.proxy, 'socks5://1.1.1.1:1080');
});

check('Tab 分隔', () => {
  assert.strictEqual(splitTokens('a@gmail.com\tpw\t1.2.3.4:8080').sep, 'tab');
  assert.strictEqual(parseImportLine('i@gmail.com\tpw7\tJBSWY3DPEHPK3PXP').totp, 'JBSWY3DPEHPK3PXP');
});
check('分号 / 全角分号', () => {
  assert.strictEqual(parseImportLine('j@gmail.com;pw8').password, 'pw8');
  assert.strictEqual(parseImportLine('j@gmail.com；pw8').password, 'pw8');
});
check('逗号 / 全角逗号', () => {
  assert.strictEqual(parseImportLine('k@gmail.com,pw9').password, 'pw9');
  assert.strictEqual(parseImportLine('k@gmail.com，pw9').password, 'pw9');
});
check('顿号 / 全角竖线 / 破折号', () => {
  assert.strictEqual(parseImportLine('l@gmail.com、pw10').password, 'pw10');
  assert.strictEqual(parseImportLine('l@gmail.com｜pw10').password, 'pw10');
  assert.strictEqual(parseImportLine('l@gmail.com—pw10').password, 'pw10');
});
check('双冒号优先于单冒号', () => {
  const s = splitTokens('m@gmail.com::pw11');
  assert.strictEqual(s.sep, 'dcolon');
  assert.strictEqual(parseImportLine('m@gmail.com::pw11').password, 'pw11');
});
check('2 个以上空格作最后手段', () => {
  assert.strictEqual(splitTokens('n@gmail.com  pw11').sep, 'space');
  assert.strictEqual(parseImportLine('n@gmail.com  pw11').password, 'pw11');
});
check('混用分隔符以最先出现的为准', () => {
  const r = parseImportLine('o@gmail.com|pw12;tail');
  assert.strictEqual(r.password, 'pw12;tail', '后面的 ; 应作为字段内容');
});
check('splitTokens 返回 {tokens, sep}', () => {
  const s = splitTokens('a@gmail.com----pw');
  assert.deepStrictEqual(s, { tokens: ['a@gmail.com', 'pw'], sep: 'dash' });
});
check('混合破折号统一分隔（2026-12-14 gray26220 实证）', () => {
  // 中文输入法混排 —- / —— / ----：旧逻辑只按 — 切 → 密码带前导 -、尾段粘死
  const r = parseImportLine('gray26220@gmail.com—-fdgfdgdfg322!——7ta2h3uaiswraskeo56teha3kifc6bba----1//05SBq1-e6eroBCgYIARAAGAUSSQF-L9Irn66VKSvQOqxwS5AIjxS3h8eZhSLRr-BnA9yTMofIUtO7r3jlak4t4vXs3dWR1Uzz67Ro90kWRw5tWDz6BexpZH2Nu-A');
  assert.strictEqual(r.email, 'gray26220@gmail.com');
  assert.strictEqual(r.password, 'fdgfdgdfg322!', '密码不能粘前导破折号');
  assert.strictEqual(r.totp, '7ta2h3uaiswraskeo56teha3kifc6bba', '32 位 base32 应落 totp');
  assert.strictEqual(r.refreshToken, '1//05SBq1-e6eroBCgYIARAAGAUSSQF-L9Irn66VKSvQOqxwS5AIjxS3h8eZhSLRr-BnA9yTMofIUtO7r3jlak4t4vXs3dWR1Uzz67Ro90kWRw5tWDz6BexpZH2Nu-A', 'RT 不能被切碎或滑进 recovery');
  assert.strictEqual(r.recovery, '');
  // -— 反向混排同样是一刀
  assert.deepStrictEqual(splitTokens('a@gmail.com-—pw——totp').tokens, ['a@gmail.com', 'pw', 'totp']);
  // 单个 - 仍不拆（密码内连字符/分组密钥）
  assert.strictEqual(splitTokens('x-my-pass').tokens.length, 1);
});
check('refreshToken 字段识别（导出第 5 段回导）', () => {
  const rt = '1//0gAAAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const r = parseImportLine(`a@gmail.com----pw----rec----JBSWY3DPEHPK3PXP----${rt}`);
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.recovery, 'rec');
  assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP');
  assert.strictEqual(r.refreshToken, rt);
  // 两行式 email----rt：RT 先于「第一位默认密码」，不会错落到 password
  assert.strictEqual(parseImportLine(`b@gmail.com----${rt}`).refreshToken, rt);
  assert.strictEqual(parseImportLine(`b@gmail.com----${rt}`).password, '');
  // 显式键值
  assert.strictEqual(parseImportLine(`c@gmail.com----pw refresh_token=${rt}`).refreshToken, rt);
});

/* ---------------------------- 2.2 空占位 ---------------------------- */
console.log('\n=== 空占位归一化 ===');
check('null / N/A / 无 等价', () => {
  const a = parseImportLine('p@gmail.com|pw|null|1.2.3.4:8080');
  const b = parseImportLine('p@gmail.com|pw|N/A|1.2.3.4:8080');
  const c = parseImportLine('p@gmail.com|pw|无|1.2.3.4:8080');
  for (const r of [a, b, c]) {
    assert.strictEqual(r.totp, '');
    assert.strictEqual(r.recovery, '');
    assert.strictEqual(r.proxy, '1.2.3.4:8080');
  }
  assert.deepStrictEqual([a.email, a.password], [b.email, b.password]);
});
check('normalizeToken 覆盖清单', () => {
  for (const t of ['null', 'NULL', 'nil', 'none', 'n/a', 'NA', '-', '--', '---', '—', "''", '""', '无', '空', '未知', 'undefined', '(空)', '【空】', '/', '\\']) {
    assert.strictEqual(normalizeToken(t), '', `${t} 应为空`);
  }
  assert.strictEqual(normalizeToken('0'), '0', '0 不吃（避免吃掉端口）');
  assert.strictEqual(normalizeToken('P@ssw0rd'), 'P@ssw0rd');
  assert.strictEqual(normalizeToken('"有引号"'), '有引号');
});

/* ---------------------------- 2.3 显式键值 ---------------------------- */
console.log('\n=== 显式键值 ===');
check('键值混排（单空格分隔）', () => {
  const r = parseImportLine('e@gmail.com 密码=pass 2fa=GEZDGNBVGY3TQOJQ 代理=http://u:p@1.2.3.4:8080');
  assert.strictEqual(r.email, 'e@gmail.com');
  assert.strictEqual(r.password, 'pass');
  assert.strictEqual(r.totp, 'GEZDGNBVGY3TQOJQ');
  assert.strictEqual(r.proxy, 'http://u:p@1.2.3.4:8080');
});
check('中文键 + 竖线', () => {
  const r = parseImportLine('f@gmail.com|密码=pass|密钥=JBSWY3DPEHPK3PXP');
  assert.strictEqual(r.password, 'pass');
  assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP');
});
check('parseKeyValue 映射到字段名', () => {
  assert.strictEqual(parseKeyValue('密码=pass').key, 'password');
  assert.strictEqual(parseKeyValue('母号=a@gmail.com').key, 'parentEmail');
  assert.strictEqual(parseKeyValue('2FA=xxx').key, 'totp');
  assert.strictEqual(parseKeyValue('role=superuser').value, 'superuser');
  assert.strictEqual(parseKeyValue('nothing=1'), null);
  assert.strictEqual(parseKeyValue('pass'), null);
});
check('键值不会误伤邮箱本体', () => {
  const r = parseImportLine('q@gmail.com|pw');
  assert.strictEqual(r.email, 'q@gmail.com');
  assert.strictEqual(r.password, 'pw');
});

/* ------------------------ 2FA 真实密钥形态（重点） ------------------------ */
console.log('\n=== 2FA 真实密钥形态 ===');
const SECRET32 = 'yiv4jdr4usfoioy43t7cnee5bwjkp4fj';
const SECRET_UP = 'YIV4JDR4USFOIOY43T7CNEE5BWJKP4FJ';

check('分组密钥不被 - 切碎（8 组×4 位）', () => {
  const r = parseImportLine('x@gmail.com-----pw---YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ');
  assert.strictEqual(r.email, 'x@gmail.com');
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.totp.replace(/-/g, ''), SECRET_UP, `实际 totp=${r.totp}`);
  assert.strictEqual(r.totp.replace(/-/g, '').length, 32);
  for (const frag of ['JDR4', 'USFO', 'BWJK', 'P4FJ']) assert.ok(r.totp.includes(frag), `缺碎片 ${frag}`);
});
check('裸 32 位小写 base32', () => {
  const r = parseImportLine(`x@gmail.com|pw|${SECRET32}`);
  assert.strictEqual(r.totp, SECRET32);
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.recovery, '', '不该落到 recovery');
});
check('裸 32 位大写 base32', () => {
  assert.strictEqual(parseImportLine(`x@gmail.com|pw|${SECRET_UP}`).totp, SECRET_UP);
});
check('2fa= 键值形态', () => {
  const r = parseImportLine(`x@gmail.com 2fa=${SECRET32}`);
  assert.strictEqual(r.totp, SECRET32);
  assert.strictEqual(r.email, 'x@gmail.com');
});
check('2fa= 键值 + 分组写法', () => {
  const r = parseImportLine('x@gmail.com 2fa=YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ');
  assert.strictEqual(r.totp.replace(/-/g, ''), SECRET_UP);
});
check('URL#SECRET 形态取密钥', () => {
  const r = parseImportLine(`x@gmail.com|pw|https://a.b/#${SECRET32}`);
  assert.strictEqual(r.totp, SECRET32.toUpperCase(), 'URL#SECRET 统一规范化大写 base32');
  assert.strictEqual(r.proxy, '', 'URL 不该被当代理');
  assert.strictEqual(r.password, 'pw');
});
check('URL#SECRET 带 & 参数截断', () => {
  assert.strictEqual(normalizeTotpValue(`https://a.b/#${SECRET32}&x=1`), SECRET32);
});
check('URL#分组密钥（带 -）也能取到', () => {
  const r = parseImportLine('x@gmail.com|pw|https://a.b/#YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ');
  assert.strictEqual(r.totp, SECRET_UP, `实际=${r.totp}`);
  assert.strictEqual(r.proxy, '');
});
check('逗号 / 冒号行里的分组密钥同样不被切碎', () => {
  for (const line of [
    'x@gmail.com,pw,YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ',
    'x@gmail.com:pw:YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ'
  ]) {
    const r = parseImportLine(line);
    assert.strictEqual(r.totp, SECRET_UP, `${line} → ${r.totp}`);
    assert.strictEqual(r.password, 'pw');
  }
});
check('32 位纯数字不算 2FA', () => {
  const digits = '12345678901234567890123456789012';
  const r = parseImportLine(`x@gmail.com|pw|${digits}`);
  assert.notStrictEqual(r.totp, digits);
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.recovery, digits, '应落成普通字段，而不是 totp');
});
check('otpauth URI 原样保留', () => {
  const uri = `otpauth://totp/x?secret=${SECRET32}&issuer=g`;
  assert.strictEqual(parseImportLine(`x@gmail.com|pw|${uri}`).totp, uri);
});

/* ---------------------------- 2.5 母子四种写法 ---------------------------- */
console.log('\n=== 母子关系写法 ===');
check('段头分组 + 缩进子号', () => {
  const p = parseImportText('[a@gmail.com]\n  b@gmail.com|p1\n  c@gmail.com|p2');
  assert.strictEqual(p.errors.length, 0, JSON.stringify(p.errors));
  assert.deepStrictEqual(p.meta, { masters: 1, children: 2, standalone: 0 });
  const kids = p.records.filter((r) => r.role === 'child');
  assert.deepStrictEqual(kids.map((r) => r.parentEmail), ['a@gmail.com', 'a@gmail.com']);
});
check('=== email === 段头', () => {
  const p = parseImportText('=== a@gmail.com ===\n c@gmail.com|p2');
  assert.strictEqual(p.records[0].role, 'master');
  assert.strictEqual(p.records[1].parentEmail, 'a@gmail.com');
});
check('#master 段头 + #end 收尾', () => {
  const p = parseImportText('#master a@gmail.com\n b@gmail.com|p1\n#end\n z@gmail.com|p9');
  assert.strictEqual(p.records.find((r) => r.email === 'b@gmail.com').parentEmail, 'a@gmail.com');
  assert.strictEqual(p.records.find((r) => r.email === 'z@gmail.com').role, 'standalone');
});
check('缩进无段头 → 紧跟上一行当母号', () => {
  const p = parseImportText('a@gmail.com|p\n  b@gmail.com|p1\n  c@gmail.com|p2');
  assert.strictEqual(p.records.find((r) => r.email === 'a@gmail.com').role, 'master');
  assert.deepStrictEqual(
    p.records.filter((r) => r.role === 'child').map((r) => r.parentEmail),
    ['a@gmail.com', 'a@gmail.com']
  );
});
check('树形符缩进（└ ├ - + >）', () => {
  for (const mk of ['- ', '+ ', '> ', '└ ', '├ ', '↳ ']) {
    const p = parseImportText(`a@gmail.com|p\n${mk}b@gmail.com|p1`);
    assert.strictEqual(p.records.find((r) => r.email === 'b@gmail.com').role, 'child', `marker ${mk}`);
  }
});
check('role=child + parent= 显式写法', () => {
  const p = parseImportText('b@gmail.com|p1|role=child|parent=a@gmail.com');
  assert.strictEqual(p.records[0].role, 'child');
  assert.strictEqual(p.records[0].parentEmail, 'a@gmail.com');
});
check('中文 角色=子 母号=', () => {
  const p = parseImportText('b@gmail.com|p1|角色=子|母号=a@gmail.com');
  assert.strictEqual(p.records[0].role, 'child');
  assert.strictEqual(p.records[0].parentEmail, 'a@gmail.com');
});
check('role 归一化（母/子/成员/主）', () => {
  assert.strictEqual(parseImportText('a@gmail.com|角色=母').records[0].role, 'master');
  assert.strictEqual(parseImportText('a@gmail.com|角色=主号').records[0].role, 'master');
  assert.strictEqual(parseImportText('b@gmail.com|角色=成员|母号=a@gmail.com').records[0].role, 'child');
  assert.strictEqual(parseImportText('a@gmail.com|角色=独立').records[0].role, 'standalone');
});

check('只有关系没有账号的行 → no_email（不造假账号）', () => {
  const p = parseImportText('角色=子 母号=boss@gmail.com');
  assert.strictEqual(p.records.length, 0, JSON.stringify(p.records));
  assert.strictEqual(p.errors[0].reason, 'no_email');
});
check('#end 之后的缩进行是孤儿', () => {
  const p = parseImportText('[a@gmail.com]\n b@gmail.com|p1\n#end\n  c@gmail.com|p2');
  assert.ok(p.errors.some((e) => e.reason === 'orphan_child'), JSON.stringify(p.errors));
  assert.ok(!p.records.some((r) => r.email === 'c@gmail.com'));
});

/* ------------------- 2.5.5 分组状态机（顶格行不再被吞） ------------------- */
console.log('\n=== 分组状态机：顶格行不再被吞 ===');

const SAMPLE5 = [
  '[master.a@gmail.com]',
  'child.a1@gmail.com-----pw1---null--JBSWY3DPEHPK3PXP',
  '  child.a2@gmail.com---pw2----null----1.2.3.4:8080',
  'master.b@gmail.com|pw3|GEZDGNBVGY3TQOJQ',
  '  child.b1@gmail.com 密码=pw4 2fa=JBSWY3DPEHPK3PXP'
].join('\n');

check('5 行样例：顶格行另起新母号（masters=2 children=3）', () => {
  const p = parseImportText(SAMPLE5);
  assert.strictEqual(p.errors.length, 0, JSON.stringify(p.errors));
  assert.deepStrictEqual(p.meta, { masters: 2, children: 3, standalone: 0 });

  const b = p.records.find((r) => r.email === 'master.b@gmail.com');
  assert.ok(b, 'master.b 必须是一条独立记录');
  assert.strictEqual(b.role, 'master');
  assert.strictEqual(b.parentEmail, '', '新母号不能挂在 master.a 下面');
  assert.strictEqual(b.depth, 0);
  assert.strictEqual(b.password, 'pw3');
  assert.strictEqual(b.totp, 'GEZDGNBVGY3TQOJQ');

  const kids = p.records.filter((r) => r.role === 'child');
  assert.deepStrictEqual(kids.map((r) => r.email), [
    'child.a1@gmail.com',
    'child.a2@gmail.com',
    'child.b1@gmail.com'
  ]);
  assert.deepStrictEqual(kids.map((r) => r.parentEmail), [
    'master.a@gmail.com',
    'master.a@gmail.com',
    'master.b@gmail.com'
  ]);
  assert.ok(kids.every((r) => r.depth === 1), JSON.stringify(kids.map((r) => r.depth)));
});

check('段头后第一条顶格行是子号（不因为段头升格成母号）', () => {
  const p = parseImportText('[a@gmail.com]\nx@gmail.com|p1');
  assert.deepStrictEqual(p.meta, { masters: 1, children: 1, standalone: 0 });
  assert.strictEqual(p.records[0].role, 'master');
  assert.strictEqual(p.records[1].role, 'child');
  assert.strictEqual(p.records[1].parentEmail, 'a@gmail.com');
});

check('组内顶格 + role=child → 仍是子号', () => {
  const p = parseImportText('[a@gmail.com]\ny@gmail.com|p0\nx@gmail.com|p1|role=child');
  assert.deepStrictEqual(p.meta, { masters: 1, children: 2, standalone: 0 });
  const x = p.records.find((r) => r.email === 'x@gmail.com');
  assert.strictEqual(x.role, 'child');
  assert.strictEqual(x.parentEmail, 'a@gmail.com');
});

check('组内顶格 + role=master → 新母号，后续缩进归它', () => {
  const p = parseImportText('[a@gmail.com]\nx@gmail.com|p1\nb@gmail.com|p2|role=master\n  z@gmail.com|p3');
  assert.deepStrictEqual(p.meta, { masters: 2, children: 2, standalone: 0 });
  const b = p.records.find((r) => r.email === 'b@gmail.com');
  assert.strictEqual(b.role, 'master');
  assert.strictEqual(b.parentEmail, '');
  const z = p.records.find((r) => r.email === 'z@gmail.com');
  assert.strictEqual(z.role, 'child');
  assert.strictEqual(z.parentEmail, 'b@gmail.com');
});

check('#end 之后的顶格行 → standalone', () => {
  const p = parseImportText('[a@gmail.com]\n  x@gmail.com|p1\n#end\nz@gmail.com|p9');
  assert.strictEqual(p.errors.length, 0, JSON.stringify(p.errors));
  const z = p.records.find((r) => r.email === 'z@gmail.com');
  assert.ok(z, 'z 应当仍是一条记录');
  assert.strictEqual(z.role, 'standalone');
  assert.strictEqual(z.parentEmail, '');
  assert.strictEqual(p.meta.masters, 1);
  assert.strictEqual(p.meta.children, 1);
});

check('两个连续段头之间没有行 → 两个母号，不产生空号/错误', () => {
  const p = parseImportText('[a@gmail.com]\n[b@gmail.com]\n  c@gmail.com|p1');
  assert.strictEqual(p.errors.length, 0, JSON.stringify(p.errors));
  assert.deepStrictEqual(
    p.records.map((r) => [r.email, r.role]),
    [
      ['a@gmail.com', 'master'],
      ['b@gmail.com', 'master'],
      ['c@gmail.com', 'child']
    ]
  );
  assert.strictEqual(p.records[2].parentEmail, 'b@gmail.com', '首条记录归后一个段头');
  assert.strictEqual(p.meta.masters, 2);
  assert.strictEqual(p.meta.standalone, 0);
});

check('回归：无段头全顶格 3 行 → 3 个 standalone', () => {
  const p = parseImportText('a@gmail.com|p1\nb@gmail.com|p2\nc@gmail.com|p3');
  assert.deepStrictEqual(p.meta, { masters: 0, children: 0, standalone: 3 });
  assert.deepStrictEqual(p.records.map((r) => r.role), ['standalone', 'standalone', 'standalone']);
  assert.ok(p.records.every((r) => r.parentEmail === ''), '老格式不能被升格成母号');
  assert.strictEqual(p.errors.length, 0);
});

await checkAsync('单个段头下 6 个子号（超容 5）→ over_capacity + groups[0].overCapacity', async () => {
  useDb();
  const lines = ['[m@gmail.com]'];
  for (let i = 0; i < 6; i++) lines.push(`  c${i}@gmail.com|p`);
  const t = await importAccounts(lines.join('\n'));
  assert.strictEqual(t.errors.length, 0, JSON.stringify(t.errors));
  assert.strictEqual(t.groups.length, 1);
  assert.strictEqual(t.groups[0].slots.used, 6);
  assert.strictEqual(t.groups[0].slots.capacity, defaultCapacity());
  assert.strictEqual(t.groups[0].overCapacity, true);
  assert.ok(t.warnings.some((w) => w.code === 'over_capacity'), JSON.stringify(t.warnings));
  assert.strictEqual(listAccounts().filter((a) => a.parentEmail === 'm@gmail.com').length, 6, '超容照常导入');
});

/* ------------------------- 状态中文名（store.STATUS） ------------------------- */
console.log('\n=== 状态中文名 ===');
check('STATUS.sms_required 有中文名（面板不再显示裸英文）', () => {
  assert.strictEqual(STATUS.sms_required, '需短信验证');
  assert.strictEqual(STATUS.otp_required, '需二次验证码', '原有状态名不能被撞掉');
  assert.strictEqual(STATUS.logged_in, '已登录');
});

/* ------------------- 分隔符：scheme URL 掩码不吞分隔符（bug A） ------------------- */
console.log('\n=== scheme URL 掩码 ===');
check('12 组「分隔符 × scheme」都能切对（---- / --- / | / tab）', () => {
  const seps = ['----', '---', '|', '\t'];
  const urls = ['http://u:p@1.1.1.1:1080', 'socks5://u:p@1.1.1.1:1080', 'socks5h://u:p@1.1.1.1:1080'];
  for (const sep of seps) {
    for (const url of urls) {
      const line = `a@gmail.com${sep}pw${sep}${url}`;
      const r = parseImportLine(line);
      assert.ok(r, `${JSON.stringify(sep)} ${url} 应解析出结果`);
      assert.strictEqual(r.email, 'a@gmail.com', `${JSON.stringify(sep)} ${url} email`);
      assert.strictEqual(r.password, 'pw', `${JSON.stringify(sep)} ${url} password`);
      assert.strictEqual(r.proxy, url, `${JSON.stringify(sep)} ${url} proxy`);
    }
  }
});

/* ------------------- 键值片段紧跟 ---- 之后（bug B） ------------------- */
console.log('\n=== ---- 之后的键值 ===');
check('----role=child----parent=y 生效，不落 recovery/label', () => {
  const r = parseImportLine('x@gmail.com----pw----role=child----parent=y@gmail.com');
  assert.strictEqual(r.email, 'x@gmail.com');
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.role, 'child');
  assert.strictEqual(r.parentEmail, 'y@gmail.com');
  assert.strictEqual(r.recovery, '', 'role= 不该落 recovery');
  assert.strictEqual(r.label, '', 'parent= 不该落 label');
});
check('---- 后的中文键 / 2fa 也生效（不影响空格写法）', () => {
  const a = parseImportLine('x@gmail.com----pw----2fa=JBSWY3DPEHPK3PXP');
  assert.strictEqual(a.password, 'pw');
  assert.strictEqual(a.totp, 'JBSWY3DPEHPK3PXP');
  const b = parseImportLine('x@gmail.com 密码=pw 2fa=JBSWY3DPEHPK3PXP');
  assert.strictEqual(b.password, 'pw');
  assert.strictEqual(b.totp, 'JBSWY3DPEHPK3PXP');
});

/* ------------------- 真实账号格式：位置优先 + 分组形状校验 ------------------- */
console.log('\n=== 真实账号格式（位置优先 / 分组形状校验） ===');
const REAL_ROW = (sep) => `demo.three@gmail.com${sep}Demo-Pass-9xQ${sep}JBSWY3DPEHPK3PXP`;

check('真实格式：---- / ----- / -------- 三种分隔符结果一致', () => {
  for (const sep of ['----', '-----', '--------']) {
    const r = parseImportLine(REAL_ROW(sep));
    assert.ok(r, `${sep} 应解析出结果`);
    assert.strictEqual(r.email, 'demo.three@gmail.com', `${sep} email`);
    assert.strictEqual(r.password, 'Demo-Pass-9xQ', `${sep} password`);
    assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP', `${sep} totp`);
    assert.strictEqual(r.recovery, '', `${sep} 不该有 recovery`);
  }
});
check('真实格式 ×3 行批量 → 3 条记录、errors 空、字段全对', () => {
  const p = parseImportText([REAL_ROW('----'), REAL_ROW('----'), REAL_ROW('----')].join('\n'));
  assert.strictEqual(p.records.length, 3);
  assert.deepStrictEqual(p.errors, []);
  assert.deepStrictEqual(p.meta, { masters: 0, children: 0, standalone: 3 });
  for (const r of p.records) {
    assert.strictEqual(r.email, 'demo.three@gmail.com');
    assert.strictEqual(r.password, 'Demo-Pass-9xQ');
    assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP');
  }
});
check('等长 4 位分组密钥仍判 totp（位置在密码之后）', () => {
  const r = parseImportLine('x@gmail.com|pw|YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ');
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.totp.replace(/-/g, ''), SECRET_UP);
  const r2 = parseImportLine('x@gmail.com|pw|ABCD-EFGH-IJKL-MNOP');
  assert.strictEqual(r2.password, 'pw');
  assert.strictEqual(r2.totp.replace(/-/g, ''), 'ABCDEFGHIJKLMNOP', '4 组 × 4 位满足形状');
});
check('不等长分组（3/9/4）不再误判 totp', () => {
  const r = parseImportLine('x@gmail.com|pw|Demo-Pass-9xQ');
  assert.strictEqual(r.password, 'pw');
  assert.strictEqual(r.totp, '', '绝不能成 totp');
  assert.strictEqual(r.recovery, 'Demo-Pass-9xQ', '退回普通字段');
  const r2 = parseImportLine('x@gmail.com|pw|Pa-Ss-W0rd');
  assert.strictEqual(r2.password, 'pw');
  assert.notStrictEqual(r2.totp, 'Pa-Ss-W0rd');
});
check('位置优先：首位分组串当密码，后面的裸 base32 才当 totp', () => {
  const r = parseImportLine('x@gmail.com|ABCD-EFGH-IJKL-MNOP|JBSWY3DPEHPK3PXP');
  assert.strictEqual(r.password, 'ABCD-EFGH-IJKL-MNOP');
  assert.strictEqual(r.totp, 'JBSWY3DPEHPK3PXP');
});

/* ---------------------------- JSON 三形态 ---------------------------- */
console.log('\n=== JSON 三形态 ===');
check('JSON 形态1：{masters:[{children:[]}]}', () => {
  const p = parseImportText(JSON.stringify({
    masters: [{ email: 'a@gmail.com', password: 'pa', children: [{ email: 'b@gmail.com', password: 'pb' }, { email: 'c@gmail.com' }] }]
  }));
  assert.strictEqual(p.errors.length, 0, JSON.stringify(p.errors));
  assert.strictEqual(p.records.length, 3);
  assert.strictEqual(p.records[0].role, 'master');
  assert.strictEqual(p.records[0].password, 'pa');
  assert.deepStrictEqual(p.records.slice(1).map((r) => r.parentEmail), ['a@gmail.com', 'a@gmail.com']);
  assert.deepStrictEqual(p.meta, { masters: 1, children: 2, standalone: 0 });
});
check('JSON 形态2：扁平 role/parent 数组', () => {
  const p = parseImportText(JSON.stringify([
    { email: 'm@gmail.com', password: 'pm' },
    { email: 'b@gmail.com', role: 'child', parent: 'm@gmail.com', totp: 'JBSWY3DPEHPK3PXP' }
  ]));
  assert.strictEqual(p.records[1].role, 'child');
  assert.strictEqual(p.records[1].parentEmail, 'm@gmail.com');
  assert.strictEqual(p.records[1].totp, 'JBSWY3DPEHPK3PXP');
});
check('JSON 形态3：老扁平数组', () => {
  const p = parseImportText(JSON.stringify([{ email: 'a@gmail.com', password: 'pa' }, { email: 'b@gmail.com' }]));
  assert.deepStrictEqual(p.meta, { masters: 0, children: 0, standalone: 2 });
  assert.strictEqual(p.records[0].password, 'pa');
});
check('JSON 坏数据 → bad_json 不抛异常', () => {
  const p = parseImportText('[{"email":');
  assert.strictEqual(p.records.length, 0);
  assert.strictEqual(p.errors[0].reason, 'bad_json');
});

/* ---------------------------- 错误分类 ---------------------------- */
console.log('\n=== 错误分类 ===');
check('orphan_child', () => {
  const p = parseImportText('  b@gmail.com|p1');
  assert.strictEqual(p.errors.length, 1);
  assert.strictEqual(p.errors[0].reason, 'orphan_child');
});
check('bad_role', () => {
  const p = parseImportText('a@gmail.com|p|角色=老板');
  assert.strictEqual(p.errors[0].reason, 'bad_role');
});
check('no_email', () => {
  const p = parseImportText('pw-only-line');
  assert.strictEqual(p.errors[0].reason, 'no_email');
});
check('cycle 自指', () => {
  const p = parseImportText('a@gmail.com|p|role=child|parent=a@gmail.com');
  assert.strictEqual(p.records.length, 0);
  assert.strictEqual(p.errors[0].reason, 'cycle');
});
check('cycle 互相指', () => {
  const p = parseImportText('a@gmail.com|p|role=child|parent=b@gmail.com\nb@gmail.com|p|role=child|parent=a@gmail.com');
  assert.strictEqual(p.records.length, 0);
  assert.ok(p.errors.every((e) => e.reason === 'cycle'));
});
check('母号不能是别人的子号', () => {
  const p = parseImportText('p1@gmail.com|p|role=child|parent=m@gmail.com\nb@gmail.com|p|role=child|parent=p1@gmail.com');
  assert.ok(p.errors.some((e) => e.reason === 'parent_is_child'), JSON.stringify(p.errors));
  assert.ok(!p.records.some((r) => r.email === 'b@gmail.com'));
});

/* ---------------------------- 导入行为 ---------------------------- */
console.log('\n=== importAccounts 行为 ===');
const ID = idForEmail;

await checkAsync('入库：母号 + 2 子号 + groups/slots', async () => {
  useDb();
  const t = await importAccounts('[a@gmail.com]\n  b@gmail.com|p1\n  c@gmail.com|p2');
  const m = byEmail('a@gmail.com');
  assert.strictEqual(m.role, 'master');
  assert.strictEqual(m.capacity, defaultCapacity());
  assert.strictEqual(byEmail('b@gmail.com').parentId, ID('a@gmail.com'));
  assert.strictEqual(byEmail('b@gmail.com').parentEmail, 'a@gmail.com');
  assert.strictEqual(byEmail('b@gmail.com').inviteState, 'none');
  assert.strictEqual(t.groups.length, 1);
  assert.deepStrictEqual(t.groups[0].slots, { used: 2, capacity: 5, free: 3 });
  assert.strictEqual(t.groups[0].overCapacity, false);
  assert.strictEqual(t.groups[0].master.isNew, true);
});

await checkAsync('母号写在子号之后仍能绑定', async () => {
  useDb();
  const t = await importAccounts('b@gmail.com|p1|role=child|parent=a@gmail.com\na@gmail.com|pa');
  assert.strictEqual(byEmail('a@gmail.com').role, 'master');
  assert.strictEqual(byEmail('b@gmail.com').parentId, ID('a@gmail.com'));
  assert.strictEqual(byEmail('b@gmail.com').parentEmail, 'a@gmail.com');
  assert.strictEqual(t.conflicts.length, 0);
});

await checkAsync('母号被引用但没出现 → 自动建号', async () => {
  useDb();
  const t = await importAccounts('b@gmail.com|p1|角色=子|母号=zz@gmail.com');
  const m = byEmail('zz@gmail.com');
  assert.ok(m, '母号应自动创建');
  assert.strictEqual(m.role, 'master');
  assert.strictEqual(m.password, '');
  assert.ok(t.items.some((i) => i.email === 'zz@gmail.com' && i.action === 'added'));
  assert.strictEqual(byEmail('b@gmail.com').parentId, ID('zz@gmail.com'));
});

await checkAsync('幂等：同 email 只补空字段，不覆盖密码/2FA', async () => {
  useDb();
  await importAccounts('a@gmail.com|pw1|JBSWY3DPEHPK3PXP');
  const t2 = await importAccounts('a@gmail.com|pw2|GEZDGNBVGY3TQOJQ');
  const a = byEmail('a@gmail.com');
  assert.strictEqual(a.password, 'pw1');
  assert.strictEqual(a.totp, 'JBSWY3DPEHPK3PXP');
  assert.strictEqual(t2.added, 0);
  assert.strictEqual(t2.updated, 0);
  assert.strictEqual(t2.skipped, 1);
});

await checkAsync('幂等：只补空字段算 updated', async () => {
  useDb();
  await importAccounts('a@gmail.com');
  const t2 = await importAccounts('a@gmail.com|pwX');
  assert.strictEqual(t2.updated, 1);
  assert.strictEqual(byEmail('a@gmail.com').password, 'pwX');
});

await checkAsync('冲突：子号已在别的母号下 → 不覆盖不改库', async () => {
  useDb();
  await importAccounts('m1@gmail.com|p\nm2@gmail.com|p\nb@gmail.com|p1|角色=子|母号=m1@gmail.com');
  const before = JSON.stringify(byEmail('b@gmail.com'));
  const t = await importAccounts('b@gmail.com|NEWPW|角色=子|母号=m2@gmail.com');
  assert.strictEqual(t.conflicts.length, 1);
  assert.strictEqual(t.conflicts[0].email, 'b@gmail.com');
  assert.strictEqual(t.conflicts[0].existingParent, 'm1@gmail.com');
  assert.strictEqual(JSON.stringify(byEmail('b@gmail.com')), before, '库内容不应变化');
  assert.strictEqual(byEmail('b@gmail.com').parentEmail, 'm1@gmail.com');
  assert.ok(t.items.some((i) => i.email === 'b@gmail.com' && i.action === 'conflict'));
});

await checkAsync('超容量：6 个子号仍导入 + over_capacity', async () => {
  useDb();
  const lines = ['m@gmail.com|p'];
  for (let i = 0; i < 6; i++) lines.push(`c${i}@gmail.com|p|角色=子|母号=m@gmail.com`);
  const t = await importAccounts(lines.join('\n'));
  assert.strictEqual(t.groups[0].slots.used, 6);
  assert.strictEqual(t.groups[0].overCapacity, true);
  assert.ok(t.warnings.some((w) => w.code === 'over_capacity'), JSON.stringify(t.warnings));
  assert.strictEqual(listAccounts().filter((a) => a.parentEmail === 'm@gmail.com').length, 6, '照常导入');
  assert.strictEqual(stats().overCapacity, 1);
});

await checkAsync('dryRun：不写库、不落盘、不触发 persist', async () => {
  useDb();
  const mtimeBefore = fs.statSync(DB_FILE).mtimeMs;
  const before = listAccounts().length;
  const t = await importAccounts('[a@gmail.com]\n b@gmail.com|p1', {}, { dryRun: true });
  assert.strictEqual(t.dryRun, true);
  assert.strictEqual(t.added, 2);
  assert.strictEqual(t.groups[0].slots.used, 1);
  assert.strictEqual(listAccounts().length, before, 'listAccounts 数量不应变化');
  assert.strictEqual(fs.statSync(DB_FILE).mtimeMs, mtimeBefore, '文件不应被写');
  assert.deepStrictEqual(readDbFile().accounts, {});
});

await checkAsync('duplicate_child 警告', async () => {
  useDb();
  const t = await importAccounts('m@gmail.com|p\nb@gmail.com|p1|角色=子|母号=m@gmail.com\nb@gmail.com|p2|角色=子|母号=m@gmail.com');
  assert.ok(t.warnings.some((w) => w.code === 'duplicate_child'), JSON.stringify(t.warnings));
  assert.strictEqual(listAccounts().filter((a) => a.email === 'b@gmail.com').length, 1);
});

await checkAsync('empty_password 警告', async () => {
  useDb();
  const t = await importAccounts('z@gmail.com');
  assert.ok(t.warnings.some((w) => w.code === 'empty_password' && w.email === 'z@gmail.com'), JSON.stringify(t.warnings));
});

await checkAsync('unknown_parent 警告 + 不入库', async () => {
  useDb();
  const t = await importAccounts('b@gmail.com|p1|角色=子|母号=not-an-email');
  assert.ok(t.errors.some((e) => e.reason === 'unknown_parent'), JSON.stringify(t.errors));
  assert.ok(t.warnings.some((w) => w.code === 'unknown_parent'), JSON.stringify(t.warnings));
  assert.strictEqual(byEmail('b@gmail.com'), undefined);
});

await checkAsync('items 结构字段齐全', async () => {
  useDb();
  const t = await importAccounts('m@gmail.com|p\n b@gmail.com|p1');
  for (const it of t.items) {
    for (const k of ['line', 'email', 'role', 'parentEmail', 'action']) assert.ok(k in it, `缺 ${k}`);
  }
  assert.ok(t.items.some((i) => i.action === 'added'));
});

/* ---------------------------- 查询 / 统计 / 删除 ---------------------------- */
console.log('\n=== 查询 / 统计 / 删除 ===');
await checkAsync('stats() 新字段', async () => {
  useDb();
  await importAccounts('[m@gmail.com]\n b@gmail.com|p1\n c@gmail.com|p2\n#end\nsolo@gmail.com|pz');
  const s = stats();
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.masters, 1);
  assert.strictEqual(s.children, 2);
  assert.strictEqual(s.standalone, 1);
  assert.strictEqual(s.overCapacity, 0);
});

await checkAsync('listAccounts 支持 role / parentId 过滤', async () => {
  useDb();
  await importAccounts('[m@gmail.com]\n b@gmail.com|p1\n c@gmail.com|p2\n#end\nsolo@gmail.com|pz');
  assert.deepStrictEqual(listAccounts({ role: 'master' }).map((a) => a.email), ['m@gmail.com']);
  assert.strictEqual(listAccounts({ role: 'child' }).length, 2);
  assert.strictEqual(listAccounts({ role: 'standalone' }).length, 1);
  assert.deepStrictEqual(listAccounts({ parentId: ID('m@gmail.com') }).map((a) => a.email).sort(), ['b@gmail.com', 'c@gmail.com']);
});

await checkAsync('删除母号 → 子号降级 standalone + history', async () => {
  useDb();
  await importAccounts('[m@gmail.com]\n b@gmail.com|p1');
  const n = await removeAccounts([ID('m@gmail.com')]);
  assert.strictEqual(n, 1);
  const b = byEmail('b@gmail.com');
  assert.ok(b, '子号应保留');
  assert.strictEqual(b.role, 'standalone');
  assert.strictEqual(b.parentId, '');
  assert.strictEqual(b.parentEmail, '');
  assert.ok(b.history.some((h) => /降级|母号/.test(h.msg || '')), JSON.stringify(b.history));
  assert.strictEqual(stats().masters, 0);
});

/* ---------------------------- v1 → v2 迁移 ---------------------------- */
console.log('\n=== 数据库 v1 → v2 迁移 ===');
check('migrateDb：v1 补全字段、零丢失、幂等', () => {
  const v1 = {
    version: 1,
    seq: 7,
    accounts: {
      abc123: { id: 'abc123', email: 'old@gmail.com', password: 'p', totp: 'T', proxy: '', status: 'logged_in', history: [{ msg: 'x' }] }
    }
  };
  const m1 = migrateDb(v1);
  assert.strictEqual(m1.toVersion, 2);
  assert.strictEqual(m1.db.version, 2);
  assert.strictEqual(m1.changed, true);
  const a = m1.db.accounts.abc123;
  assert.strictEqual(a.email, 'old@gmail.com', '老字段零丢失');
  assert.strictEqual(a.password, 'p');
  assert.strictEqual(a.totp, 'T');
  assert.strictEqual(a.status, 'logged_in');
  assert.strictEqual(a.history.length, 1);
  assert.strictEqual(a.role, 'standalone');
  assert.strictEqual(a.parentId, '');
  assert.strictEqual(a.parentEmail, '');
  assert.strictEqual(a.capacity, 5);
  assert.strictEqual(a.inviteState, 'none');
  assert.strictEqual(a.groupKey, '');
  assert.strictEqual(m1.db.seq, 7);

  const m2 = migrateDb(m1.db);
  assert.strictEqual(m2.changed, false, '二次执行应无改动');
  assert.strictEqual(m2.migrated, 0);
});

check('migrateDb：缺 version 也按 v1 处理', () => {
  const m = migrateDb({ accounts: { x1: { id: 'x1', email: 'a@gmail.com' } } });
  assert.strictEqual(m.fromVersion, 0);
  assert.strictEqual(m.db.version, 2);
  assert.strictEqual(m.db.accounts.x1.role, 'standalone');
  assert.strictEqual(m.db.seq, 1);
});

check('migrateDb：parentId 有邮箱空 → 回填；指向不存在 → 解除', () => {
  const m = migrateDb({
    version: 1,
    seq: 1,
    accounts: {
      m1: { id: 'm1', email: 'm@gmail.com' },
      c1: { id: 'c1', email: 'c@gmail.com', parentId: 'm1' },
      c2: { id: 'c2', email: 'd@gmail.com', parentId: 'ghost' }
    }
  });
  assert.strictEqual(m.db.accounts.c1.parentEmail, 'm@gmail.com');
  assert.strictEqual(m.db.accounts.c1.role, 'child');
  assert.strictEqual(m.db.accounts.c2.parentId, '');
  assert.strictEqual(m.db.accounts.c2.role, 'standalone');
});

await checkAsync('读 v1 文件 → 落盘成 v2', async () => {
  const v1 = {
    version: 1,
    seq: 1,
    accounts: { [ID('old@gmail.com')]: { id: ID('old@gmail.com'), email: 'old@gmail.com', password: 'p1', status: 'pending' } }
  };
  fs.writeFileSync(DB_FILE, JSON.stringify(v1), 'utf8');
  const rows = listAccounts(); // 读即迁移
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].role, 'standalone');
  const onDisk = readDbFile();
  assert.strictEqual(onDisk.version, 2, '文件应升级为 v2');
  assert.strictEqual(onDisk.accounts[ID('old@gmail.com')].capacity, 5);
  assert.strictEqual(onDisk.accounts[ID('old@gmail.com')].password, 'p1');
  const again = readDbFile();
  assert.strictEqual(again.version, 2, '幂等');
});

await checkAsync('v2 库再读不产生改动', async () => {
  useDb();
  await importAccounts('a@gmail.com|p');
  const seq1 = readDbFile().seq;
  listAccounts();
  assert.strictEqual(readDbFile().seq, seq1);
  assert.strictEqual(readDbFile().version, 2);
});

/* ---------------------------- 状态表守卫 ---------------------------- *
 * 只读 runner.js 文本 + 正则，不 import 它（会拉进 playwright/browser）。
 * 目的：将来有人把外部状态值（qr_challenge / no_account / unknown 等）
 * 直接 setStatus(id, r.state) 写库时，这里先红，而不是运行期才抛错。
 * -------------------------------------------------------------------- */
console.log('\n=== 状态表守卫（静态） ===');

const RUNNER_SRC = fs.readFileSync(path.resolve('src/runner.js'), 'utf8');

/** 去掉行注释与块注释（块注释用等长空白+换行替换，行号不偏移） */
function stripJsComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/** 取 STATUS_FROM_LOGIN = { ... } 的对象体（按花括号配对，不靠贪婪正则） */
function statusFromLoginBody(src) {
  const start = src.search(/STATUS_FROM_LOGIN\s*=\s*\{/);
  assert.ok(start >= 0, 'runner.js 里找不到 STATUS_FROM_LOGIN 定义');
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error('STATUS_FROM_LOGIN 的花括号没闭合');
}

/** 逐条解析映射：键: '值'、键: "值"、键: 标识符、以及 ES6 简写「键」都认 */
function readMappingEntries(body) {
  const keys = []; // 键集合：覆盖检查要按「键」比，不能按「值」比（no_account→bad_password 这种）
  const values = [];
  const dynamic = [];
  for (const chunk of stripJsComments(body).split(',')) {
    const e = chunk.trim();
    if (!e) continue;
    const kv = e.match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/);
    if (!kv) {
      const shorthand = e.match(/^([A-Za-z_$][\w$]*)$/);
      if (shorthand) {
        keys.push(shorthand[1]);
        values.push(shorthand[1]); // 简写：值 === 键
      } else dynamic.push(e);
      continue;
    }
    keys.push(kv[1]);
    const raw = kv[2].trim();
    const lit = raw.match(/^'([^']*)'$/) || raw.match(/^"([^"]*)"$/);
    // logged_in:'logged_in' 与 qr_challenge:'needs_verification' 走同一条规则，取「值」
    if (lit) values.push(lit[1]);
    else dynamic.push(`${kv[1]}: ${raw}`);
  }
  return { keys, values, dynamic };
}

/** 按顶层逗号切参数，忽略字符串/括号内的逗号 */
function splitTopLevelArgs(s) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      cur += c;
      if (c === '\\') {
        cur += s[++i] ?? '';
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      cur += c;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      depth--;
      cur += c;
      continue;
    }
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

/** 抓所有 setStatus(<接收者>, <第二参数>, ...)；接收者不限（account.id / acc.id …） */
function readSetStatusSecondArgs(src) {
  const clean = stripJsComments(src);
  const literals = [];
  const dynamic = [];
  const re = /setStatus\s*\(/g;
  let m;
  while ((m = re.exec(clean))) {
    const open = clean.indexOf('(', m.index);
    let depth = 0;
    let quote = null;
    let end = -1;
    for (let i = open; i < clean.length; i++) {
      const c = clean[i];
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        quote = c;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) throw new Error('runner.js 里有没闭合的 setStatus( 调用');
    const args = splitTopLevelArgs(clean.slice(open + 1, end));
    const line = clean.slice(0, m.index).split('\n').length;
    const arg2 = args[1] ?? '';
    const lit = arg2.match(/^'([^']*)'$/) || arg2.match(/^"([^"]*)"$/);
    if (lit) literals.push({ value: lit[1], line });
    else dynamic.push({ expr: arg2, line });
    re.lastIndex = end + 1;
  }
  return { literals, dynamic };
}

const LOGIN_MAP = readMappingEntries(statusFromLoginBody(RUNNER_SRC));
const SET_STATUS_ARGS = readSetStatusSecondArgs(RUNNER_SRC);
const RUNNER_STATUS_VALUES = [
  ...new Set([...LOGIN_MAP.values, ...SET_STATUS_ARGS.literals.map((x) => x.value)])
];

check('STATUS 新增三键的中文名', () => {
  assert.strictEqual(STATUS.qr_challenge, '需二维码验证');
  assert.strictEqual(STATUS.no_account, '账号不存在');
  assert.strictEqual(STATUS.unknown, '未知');
});

check('runner 写出的状态值全部 ∈ STATUS 白名单（静态）', () => {
  assert.ok(LOGIN_MAP.values.length >= 5, 'STATUS_FROM_LOGIN 只抓到 <5 个值，解析可能失效');
  assert.ok(
    SET_STATUS_ARGS.literals.length >= 5,
    `setStatus 字面量只抓到 ${SET_STATUS_ARGS.literals.length} 个，解析可能失效`
  );
  const allowed = new Set(Object.keys(STATUS));
  const missing = RUNNER_STATUS_VALUES.filter((v) => !allowed.has(v));
  assert.deepStrictEqual(
    missing,
    [],
    `runner.js 会写出 STATUS 表里没有的状态：${missing.join(', ')}（请补进 src/store.js 的 STATUS）`
  );
});

/* 动态第二参数（setStatus(id, status) / setStatus(id, r.state)）字面量检查看不到，
   所以额外要求它们的来源必须是 STATUS_FROM_LOGIN —— 该映射的值已被上一条断言覆盖。
   这样「有人改成 setStatus(id, r.state) 直接写库」也会在这里先红。 */
check('runner 里 setStatus 的动态第二参数都源自 STATUS_FROM_LOGIN', () => {
  const clean = stripJsComments(RUNNER_SRC);
  const offenders = [];
  for (const d of SET_STATUS_ARGS.dynamic) {
    const expr = d.expr;
    if (/^STATUS_FROM_LOGIN\s*\[/.test(expr)) continue; // 内联查表
    const ident = expr.match(/^([A-Za-z_$][\w$]*)$/);
    if (ident) {
      const name = ident[1];
      const declRe = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]*)`, 'g');
      const head = clean.split('\n').slice(0, d.line).join('\n');
      let last = null;
      let m;
      while ((m = declRe.exec(head))) last = m[1];
      if (last && /STATUS_FROM_LOGIN/.test(last)) continue; // 局部变量来自查表
    }
    offenders.push(`L${d.line}: setStatus(..., ${expr})`);
  }
  assert.deepStrictEqual(
    offenders,
    [],
    `这些动态状态值无法静态证明属于 STATUS 白名单：${offenders.join('；')}——改成 STATUS_FROM_LOGIN[...] 或字符串字面量`
  );
});

check('STATUS_FROM_LOGIN 的映射值全是字符串字面量（否则静态守卫覆盖不到）', () => {
  assert.deepStrictEqual(
    LOGIN_MAP.dynamic,
    [],
    `STATUS_FROM_LOGIN 出现非字面量：${LOGIN_MAP.dynamic.join(' | ')}`
  );
});

/* 上两条只证明「映射出的值 ⊆ STATUS」，证明不了「键覆盖 login.js 的全部 state」。
   runner 落库用的是 STATUS_FROM_LOGIN[r.state] || 'error'：键缺失不抛错，
   会静默变成 error（面板显示「错误」）——logged_out 就是这么漏掉的。
   所以这里单独守键覆盖：login.js 产出的每个 state 字面量都必须是映射的键。 */
function readLoginJsStates(src) {
  const seen = new Set();
  // 宽松匹配（login.js 正在被并发改）：state 与冒号之间允许任意空白含换行，
  // 单双引号都认；前面不能是标识符字符或「.」——`cls.state : 'null'` 这种三元/属性访问不是 state 字面量。
  const re = /(?<![A-Za-z0-9_$.])state\s*:\s*['"]([a-z_]+)['"]/g;
  let m;
  while ((m = re.exec(src))) seen.add(m[1]);
  return [...seen].sort();
}

const LOGIN_STATES = readLoginJsStates(fs.readFileSync(path.resolve('src/google/login.js'), 'utf8'));
const MAP_KEYS = new Set(LOGIN_MAP.keys);

check('STATUS_FROM_LOGIN 的键覆盖 login.js 产出的全部 state 字面量', () => {
  assert.ok(
    LOGIN_STATES.length >= 5,
    `从 src/google/login.js 只抓到 ${LOGIN_STATES.length} 个 state 字面量，抓取正则可能失效`
  );
  const missing = LOGIN_STATES.filter((s) => !MAP_KEYS.has(s));
  assert.deepStrictEqual(
    missing,
    [],
    `STATUS_FROM_LOGIN 缺这些键：${missing.join(', ')}` +
      `（login.js 会产出它们，缺键会被 || 'error' 兜成 error、面板显示「错误」）`
  );
});

console.log(
  `  · login.js state 共 ${LOGIN_STATES.length} 个 / STATUS_FROM_LOGIN 键 ${MAP_KEYS.size} 个：` +
    LOGIN_STATES.map((s) => `${s}${MAP_KEYS.has(s) ? '✓' : '✗'}`).join(' ')
);

console.log(
  `  · STATUS_FROM_LOGIN 值 ${LOGIN_MAP.values.length} 处 / 去重 ${[...new Set(LOGIN_MAP.values)].length} 个：${[
    ...new Set(LOGIN_MAP.values)
  ].join(', ')}`
);
console.log(
  `  · setStatus 第二参数：字面量 ${SET_STATUS_ARGS.literals.length} 处，动态 ${SET_STATUS_ARGS.dynamic.length} 处` +
    (SET_STATUS_ARGS.dynamic.length
      ? `（${SET_STATUS_ARGS.dynamic.map((d) => `L${d.line}: ${d.expr}`).join('；')}）`
      : '')
);
console.log(
  `  · 合并去重后 ${RUNNER_STATUS_VALUES.length} 个值全部落在 STATUS（${Object.keys(STATUS).length} 键）内`
);

await checkAsync('setStatus 白名单：三个新状态可落库、bogus 抛错且不写盘', async () => {
  useDb();
  await importAccounts('guard@gmail.com|p');
  const gid = byEmail('guard@gmail.com').id;
  for (const s of ['qr_challenge', 'no_account', 'unknown']) {
    await setStatus(gid, s);
    assert.strictEqual(readDbFile().accounts[gid].status, s, `${s} 应写入磁盘`);
  }
  const beforeBytes = fs.readFileSync(DB_FILE);
  let thrown = null;
  try {
    await setStatus(gid, 'bogus');
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "setStatus(gid, 'bogus') 应抛错");
  assert.match(thrown.message, /未知状态/, '错误信息应说明未知状态');
  assert.ok(fs.readFileSync(DB_FILE).equals(beforeBytes), '抛错时不得写盘');
  assert.strictEqual(readDbFile().accounts[gid].status, 'unknown', '库中原状态应保持不变');
});

/* ---------------------------- 兼容性收尾 ---------------------------- */
console.log('\n=== 兼容性收尾 ===');
check('getAccount 保留老字段', () => {
  useDb();
  assert.strictEqual(getAccount('nope'), null);
});
check('parseImportLine 仍返回单条或 null', () => {
  assert.strictEqual(parseImportLine(''), null);
  assert.strictEqual(parseImportLine(null), null);
  const r = parseImportLine('w@gmail.com|pw');
  assert.strictEqual(r.role, 'standalone');
  assert.strictEqual(r.depth, 0);
});

console.log(`\n新增用例：${pass + fail - baseline} 条`);

/* ---------- 三种指定输入的实测输出 ---------- */
console.log('\n=== 实测输出：a@gmail.com-----pw---null--JBSWY3DPEHPK3PXP ===');
console.log(JSON.stringify(parseImportText('a@gmail.com-----pw---null--JBSWY3DPEHPK3PXP').records[0]));

console.log('\n=== 实测输出：[a@gmail.com] + 缩进两行 ===');
console.log(JSON.stringify(parseImportText('[a@gmail.com]\n  b@gmail.com|p1\n  c@gmail.com|p2'), null, 0));

console.log('\n=== 实测输出：JSON 嵌套形态 ===');
console.log(
  JSON.stringify(
    parseImportText(JSON.stringify({ masters: [{ email: 'a@gmail.com', password: 'pa', children: [{ email: 'b@gmail.com' }] }] })),
    null,
    0
  )
);

/* ---------- 确认真库没被写脏 ---------- */
let realDbOk = true;
const realDbAfter = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;
if (String(realDbBefore) !== String(realDbAfter)) {
  realDbOk = false;
  console.log('\x1b[31m[FAIL]\x1b[0m data/db.json 被改动了，正在还原');
  if (realDbBefore) fs.writeFileSync(REAL_DB, realDbBefore);
} else {
  console.log(`\n[OK] data/db.json 未被改动（${realDbAfter ? realDbAfter.length : 0} 字节）`);
}
if (!realDbOk) fail++;

try {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
} catch {}

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);

