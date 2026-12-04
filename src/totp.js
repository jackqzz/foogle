import crypto from 'node:crypto';

/**
 * 原生 TOTP（RFC 6238），行为与 `python -m greg.totp` 对齐。
 *
 * 为什么以 greg.totp 为基准：本项目的 Google 账号是一批批从那条注册流程里产出的，
 * secret 由那套流程写库，验收口径也只能是那套实现。两边的关键共识是：
 *
 *   串长 % 8 === 0  -> "std"      RFC 4648 标准解码，一位不丢（16/26? 只认 16/32 这类合法长度）
 *   串长 % 8 !== 0  -> "lenient"  按 5bit 位流拼、按 8bit 切、尾部余位丢弃
 *
 * 长度是 8 的倍数时，位流解码与严格解码结果**完全相同**（40 bit 刚好切 5 字节），
 * 但 std 路径不做 0/1/8/9 纠错，所以含 9 的 32 字符串在 std 下必须报错 —— 与 python 一致。
 *
 * 常用入口：
 *   totp(secret)            // 当前 6 位码
 *   describe(secret)        // 排查：key/mode/剩余秒/码
 *   verify(secret, code)    // 容错验证
 *   candidates(secret)      // 码老是不对时，几种解码下的码
 *   secretFromUri(input)    // 兼容 otpauth:// 与 https://x/#SECRET
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 抄写纠错：有人会把 O/I/B/G 抄成 0/1/8/9（只在 lenient 路径生效，与 greg 一致） */
const CONFUSABLE = { 0: 'O', 1: 'I', 8: 'B', 9: 'G' };

/** Python base64.b32decode 允许的补位数量：数据字符数 % 8 -> '=' 个数 */
const PAD_FOR_REMAINDER = { 0: 0, 2: 6, 4: 4, 5: 3, 7: 1 };

/* ------------------------------------------------------------------ *
 * secret 归一化
 * ------------------------------------------------------------------ */

function safeUnquote(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function secretFromOtpauth(s) {
  let sec = '';
  try {
    sec = new URL(s).searchParams.get('secret') || '';
  } catch {
    /* 交给下面的正则兜底 */
  }
  if (!sec) {
    const m = s.match(/[?&#]secret=([^&]+)/i);
    if (m) sec = safeUnquote(m[1]);
  }
  return sec;
}

/**
 * 把各种形态归一化成大写 base32：otpauth:// 取 secret 参数；含 '#' 取 '#' 之后；
 * '&' 之后截掉；去空格/短横/尾部 '='。支持 0/1/8/9 纠错（纠错发生在解码阶段）。
 * @param {string} input
 * @returns {string} 大写 base32（不含填充）
 */
export function parseSecret(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) throw new Error('TOTP secret 为空：没有可解析的密钥串');

  if (/^otpauth:\/\//i.test(s)) {
    const sec = secretFromOtpauth(s);
    if (sec) s = sec;
  } else if (/^https?:\/\//i.test(s)) {
    /* 2FA 平台分享链接：https://2fa.fb.tools/<secret>、https://2fa.live/totp/<secret> 这类。
       路径最后一段才是密钥；整串喂下去会被当成 base32 文本解析成 'HTTPS://2FA.FB.TOOLS/…' 这种垃圾
       （2026-12-04 实证：mohamed 的 2FA 就是这样丢的，导入后 totp 字段为空）。
       带 # 的形态（https://example.com/#SECRET）也走这里——先剥 query/fragment 再取最后一段。 */
    const tail = s.includes('#')
      ? safeUnquote(s.slice(s.indexOf('#') + 1)).trim()
      : s.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
    if (tail) s = tail;
  } else if (s.includes('#')) {
    // https://example.com/#SECRET 形态
    s = safeUnquote(s.slice(s.indexOf('#') + 1)).trim();
  }

  s = s.split('&')[0];
  // 尾部 '=' 填充，以及 'secret=XXX' 这类没被 otpauth 分支吃掉的残留，都在这一步清掉
  s = s.split('=')[0];
  s = s.toUpperCase().replace(/[\s\u3000-]/g, '');

  if (!s) throw new Error('TOTP secret 为空：归一化后没有剩余字符');
  return s;
}

/** 保留历史别名：login.js 一直在 import 它 */
export function secretFromUri(input) {
  return parseSecret(input);
}

/* ------------------------------------------------------------------ *
 * base32 解码
 * ------------------------------------------------------------------ */

/**
 * 按位流解码：5bit 一组拼起来，按 8bit 切，余位丢弃。
 * @param {string} s     已 normalize 的串（也接受原始输入，内部会再 normalize 一次）
 * @param {{correct?: boolean}} [opts] correct=true 时套 0/1/8/9 纠错
 */
function bitstreamDecode(s, { correct = true } = {}) {
  let value = 0;
  let bits = 0;
  const out = [];
  for (const ch of s) {
    let idx = B32.indexOf(ch);
    if (idx === -1 && correct) {
      const alt = CONFUSABLE[ch];
      if (alt) idx = B32.indexOf(alt);
    }
    if (idx === -1) throw new Error(`非法 base32 字符: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 宽松 base32 解码（历史导出，等价于 lenient 路径） */
export function base32Decode(input) {
  const s = parseSecret(input);
  return bitstreamDecode(s);
}

/** RFC 4648 标准解码：长度必须是 8 的倍数，不做 0/1/8/9 纠错 */
function strictDecode(s) {
  if (s.length % 8 !== 0) throw new Error(`标准 base32 长度必须是 8 的倍数: ${s.length}`);
  return bitstreamDecode(s, { correct: false });
}

/** 模拟 python base64.b32decode(s + '=' * padLen)：补位不合法就报错 */
function decodePadded(s, padLen) {
  const total = s.length + padLen;
  if (total % 8 !== 0) throw new Error('Incorrect padding');
  const need = PAD_FOR_REMAINDER[s.length % 8];
  if (need === undefined || need !== padLen) throw new Error('Incorrect padding');
  return bitstreamDecode(s, { correct: false });
}

/**
 * 按串长自动选路，与 greg.totp.decode_key 一致。
 * @returns {{key: Buffer, mode: 'std'|'lenient', droppedBits: number, chars: number, bits: number}}
 */
export function decodeKey(secret) {
  const s = parseSecret(secret);
  const chars = s.length;
  const bits = chars * 5;
  if (chars % 8 === 0) {
    return { key: strictDecode(s), mode: 'std', droppedBits: 0, chars, bits };
  }
  return { key: bitstreamDecode(s), mode: 'lenient', droppedBits: bits % 8, chars, bits };
}

/* ------------------------------------------------------------------ *
 * HOTP / TOTP
 * ------------------------------------------------------------------ */

function hotp(key, counter, digits = 6, algorithm = 'sha1') {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(counter)));
  const h = crypto.createHmac(algorithm, key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin =
    ((h[off] & 0x7f) << 24) | ((h[off + 1] & 0xff) << 16) | ((h[off + 2] & 0xff) << 8) | (h[off + 3] & 0xff);
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/**
 * RFC 6238 TOTP（默认 Google Authenticator 参数：SHA1 / 6 位 / 30 秒）
 * @param {string} secret base32 / otpauth / #SECRET
 * @param {{digits?:number, period?:number, at?:number, algorithm?:string}} [opts] at 为毫秒时间戳
 */
export function totp(secret, { digits = 6, period = 30, at = Date.now(), algorithm = 'sha1' } = {}) {
  const { key } = decodeKey(secret);
  if (!key.length) throw new Error('TOTP secret 为空：解码后 key 长度为 0');
  return hotp(key, Math.floor(at / 1000 / period), digits, algorithm);
}

/** 剩余有效秒数（1..period），用于决定是否等下一窗口 */
export function totpRemaining({ period = 30, at = Date.now() } = {}) {
  return period - (Math.floor(at / 1000) % period);
}

/**
 * 排查用：一次给出 key、长度、模式、码、剩余秒。
 * 字段名与 greg.totp.describe 对应（dropped_bits -> droppedBits，key_hex -> keyHex）。
 * @returns {{secret:string, chars:number, bits:number, droppedBits:number, keyHex:string,
 *            keylen:number, mode:string, code:string, remain:number}}
 */
export function describe(secret, { at = Date.now() } = {}) {
  const s = parseSecret(secret);
  const { key, mode, droppedBits, chars, bits } = decodeKey(s);
  return {
    secret: s,
    chars,
    bits,
    droppedBits,
    keyHex: key.toString('hex'),
    keylen: key.length,
    mode,
    code: hotp(key, Math.floor(at / 1000 / 30)),
    remain: totpRemaining({ at })
  };
}

/** 容错验证：允许前后各 window 个窗口 */
export function verify(secret, code, { window = 1, at = Date.now(), period = 30 } = {}) {
  const { key } = decodeKey(secret);
  const want = String(code == null ? '' : code).replace(/\s+/g, '');
  const cur = Math.floor(at / 1000 / period);
  for (let d = -window; d <= window; d++) {
    if (hotp(key, cur + d) === want) return true;
  }
  return false;
}

/**
 * 同一个 secret 串在几种解码下的码，用于排查「码总是不对」。
 * 值形如 "123456 (keylen=20)"，与 greg.totp.candidates 一致。
 * @returns {Record<string,string>}
 */
export function candidates(secret, { at = Date.now() } = {}) {
  const s = parseSecret(secret);
  const out = {};
  const counter = Math.floor(at / 1000 / 30);
  const variants = {};

  if (s.length % 8 === 0) {
    try {
      variants.std = strictDecode(s);
    } catch {
      /* 含 0/1/8/9 等非标准字符时 std 必然失败，交给 lenient */
    }
  }
  try {
    variants.lenient = bitstreamDecode(s);
  } catch (e) {
    out.lenient_err = e.message;
  }
  for (const padLen of [1, 3, 4, 6]) {
    try {
      variants[`pad${padLen}`] = decodePadded(s, padLen);
    } catch {
      /* 补位数不合法的组合直接跳过，与 python 的 except: pass 等价 */
    }
  }
  try {
    variants.prepend0 = bitstreamDecode(`A${s}`);
  } catch {
    /* 忽略 */
  }

  for (const [name, key] of Object.entries(variants)) {
    if (key && key.length) out[name] = `${hotp(key, counter)} (keylen=${key.length})`;
  }
  return out;
}
