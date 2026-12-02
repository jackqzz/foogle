#!/usr/bin/env node
/**
 * src/totp.js 自检：以 python -m greg.totp 为基准的验收用例，不联网、不依赖 Chrome。
 *
 * 只用与时间无关的量（keyHex / mode / chars / keylen / droppedBits）做断言，
 * 时间相关的部分全部走 RFC 6238 官方向量（固定 T），不硬编码当前窗口的码。
 */
import assert from 'node:assert';
import {
  parseSecret,
  decodeKey,
  totp,
  totpRemaining,
  secretFromUri,
  describe,
  verify,
  candidates,
  base32Decode
} from '../src/totp.js';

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

const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 附录 B 的 SHA1 密钥 ASCII "12345678901234567890"
const PLAIN = 'yiv4jdr4usfoioy43t7cnee5bwjkp4fj'; // 本项目实测基准密钥
const KEY_HEX = 'c22bc48e3ca48ae43b1cdcfe26909d0d92a7f0a9'; // greg.totp 对 PLAIN 的输出
const PLAIN30 = 'yiv4jdr4usfoioy43t7cnee5bwjkp4'; // 30 字符 -> lenient
const GROUPED = 'YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ';

console.log('=== RFC 6238 官方向量（SHA1 / 8 位 / 30s） ===');
const RFC_VECTORS = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130']
];
for (const [sec, want] of RFC_VECTORS) {
  check(`RFC6238 T=${sec}s -> ${want}`, () => {
    assert.strictEqual(totp(RFC, { digits: 8, at: sec * 1000 }), want);
  });
}

console.log('\n=== describe 与 greg.totp 对齐（32 字符 / std） ===');
const d32 = describe(PLAIN);
check('32 字符 secret -> chars 32', () => assert.strictEqual(d32.chars, 32));
check('32 字符 secret -> bits 160', () => assert.strictEqual(d32.bits, 160));
check('32 字符 secret -> droppedBits 0', () => assert.strictEqual(d32.droppedBits, 0));
check('32 字符 secret -> keyHex 与 greg 一致', () => assert.strictEqual(d32.keyHex, KEY_HEX));
check('32 字符 secret -> keylen 20', () => assert.strictEqual(d32.keylen, 20));
check('32 字符 secret -> mode std', () => assert.strictEqual(d32.mode, 'std'));
check('32 字符 secret -> secret 归一大写', () => assert.strictEqual(d32.secret, 'YIV4JDR4USFOIOY43T7CNEE5BWJKP4FJ'));
check('describe 带 remain/code 字段', () => {
  assert.ok(d32.code.match(/^\d{6}$/), `code=${d32.code}`);
  assert.ok(d32.remain >= 1 && d32.remain <= 30, `remain=${d32.remain}`);
});

console.log('\n=== 30 字符（非 8 倍数）-> lenient ===');
const d30 = describe(PLAIN30);
check('30 字符 secret -> chars 30', () => assert.strictEqual(d30.chars, 30));
check('30 字符 secret -> mode lenient', () => assert.strictEqual(d30.mode, 'lenient'));
check('30 字符 secret -> droppedBits 6', () => assert.strictEqual(d30.droppedBits, 6));
check('30 字符 secret -> keylen 18', () => assert.strictEqual(d30.keylen, 18));
check('30 字符 secret -> keyHex 是 32 字符那条的 18 字节前缀', () => {
  assert.strictEqual(d30.keyHex, KEY_HEX.slice(0, 36));
});

console.log('\n=== 输入形态归一化 ===');
check('4 位分组串与裸 32 位串 keyHex 相等', () => {
  assert.strictEqual(describe(GROUPED).keyHex, d32.keyHex);
});
check('otpauth:// 形态与裸串 keyHex 相等', () => {
  const uri = 'otpauth://totp/x?secret=YIV4JDR4USFOIOY43T7CNEE5BWJKP4FJ&issuer=g';
  assert.strictEqual(describe(uri).keyHex, d32.keyHex);
});
check('https://x/#SECRET 形态与裸串 keyHex 相等', () => {
  assert.strictEqual(describe(`https://example.com/#${PLAIN}`).keyHex, d32.keyHex);
});
check('# 之后的 & 尾巴被截掉', () => {
  assert.strictEqual(describe(`https://example.com/#${PLAIN}&issuer=g`).keyHex, d32.keyHex);
});
check('secretFromUri 是 parseSecret 的别名（含 otpauth 小写）', () => {
  assert.strictEqual(secretFromUri('otpauth://totp/x?secret=jbsWY3dpehpk3pxp&issuer=g'), 'JBSWY3DPEHPK3PXP');
});
check('parseSecret 去空格/短横/尾部 =', () => {
  assert.strictEqual(parseSecret(' jbsw y3dp-ehpk 3pxp=== '), 'JBSWY3DPEHPK3PXP');
});
check('base32Decode 保留（MZXW6=== -> foo）', () => {
  assert.strictEqual(base32Decode('MZXW6===').toString('utf8'), 'foo');
});

console.log('\n=== 0/1/8/9 纠错（只在 lenient 路径） ===');
check('含 9 的 lenient 串经 9->G 纠错后能算出码', () => {
  const key9 = decodeKey('JBSWY3DPEHPK3PXP9').key;
  const keyG = decodeKey('JBSWY3DPEHPK3PXPG').key;
  assert.deepStrictEqual(key9, keyG, '9 应被纠错成 G');
  assert.match(totp('JBSWY3DPEHPK3PXP9'), /^\d{6}$/);
});
check('含 9 的 32 字符串在 std 路径必须报错（与 greg 一致）', () => {
  assert.throws(() => describe('YIV4JDR4USFOIOY43T7CNEE5BWJKP4F9'), /非法 base32 字符/);
});
check('同一串 candidates 里有 lenient 兜底、没有 std', () => {
  const c = candidates('YIV4JDR4USFOIOY43T7CNEE5BWJKP4F9');
  assert.ok(c.lenient, 'lenient 应该能算出来');
  assert.ok(!c.std, 'std 不该出现在结果里');
});

console.log('\n=== verify / candidates / totpRemaining ===');
const AT = 1700000017000; // 固定时刻，断言可复现
check('verify 对当前窗口返回 true', () => {
  assert.strictEqual(verify(PLAIN, totp(PLAIN, { at: AT }), { at: AT }), true);
});
check('verify 对本窗口 +3 返回 false', () => {
  const later = totp(PLAIN, { at: AT + 3 * 30000 });
  assert.strictEqual(verify(PLAIN, later, { at: AT }), false);
});
check('verify 允许前后各 window 个窗口', () => {
  const next = totp(PLAIN, { at: AT + 30000 });
  assert.strictEqual(verify(PLAIN, next, { at: AT, window: 1 }), true);
  assert.strictEqual(verify(PLAIN, next, { at: AT, window: 0 }), false);
});
check('candidates 至少返回 std 与 lenient', () => {
  const c = candidates(PLAIN);
  assert.ok(c.std, 'std 缺失');
  assert.ok(c.lenient, 'lenient 缺失');
  assert.match(c.std, /^\d{6} \(keylen=20\)$/);
});
check('totpRemaining 在 1..30 之间（固定时刻可复现）', () => {
  const now = totpRemaining();
  assert.ok(now >= 1 && now <= 30, `now=${now}`);
  assert.strictEqual(totpRemaining({ at: 59000 }), 1);
  assert.strictEqual(totpRemaining({ at: 30000 }), 30);
});

console.log('\n=== 错误可读 ===');
check('空 secret 抛可读错误', () => {
  assert.throws(() => parseSecret('   '), /TOTP secret 为空/);
  assert.throws(() => totp(''), /TOTP secret 为空/);
});
check('纯非法串抛可读错误', () => {
  assert.throws(() => totp('!!!!'), /非法 base32 字符/);
  assert.throws(() => describe('abc!def'), /非法 base32 字符/);
});

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
