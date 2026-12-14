import crypto from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 系统账号（登录体系）的纯密码学工具
 * ------------------------------------------------------------------
 * 这里只放「不碰库」的纯函数：id/密码/会话令牌的生成与校验、Cookie 解析。
 * 用户数据与会话数据都在 store.js（与账号/代理同库同锁）。
 *
 * 角色（2026-12-14 用户裁决）：
 *   super   超级管理员：全部权限
 *   admin   管理员：不能增删账号、不能改角色；可创建「渠道」账号、可改密码
 *   channel 渠道：只有扫码与导入账号（控制台只开扫码台）
 * ------------------------------------------------------------------ */

export const USER_ROLES = ['super', 'admin', 'channel'];
export const ROLE_LABEL = { super: '超级管理员', admin: '管理员', channel: '渠道' };

/** 登录账号 id：16 位大小写字母 + 数字混合（用户裁决）。
 *  字母数字保证可安全放进 URL / Cookie / 正则，不需要转义。 */
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const USER_ID_LEN = 16;
const RE_USER_ID = /^[A-Za-z0-9]{16}$/;

export function makeUserId() {
  const bytes = crypto.randomBytes(USER_ID_LEN);
  let out = '';
  for (let i = 0; i < USER_ID_LEN; i++) out += ID_CHARS[bytes[i] % ID_CHARS.length];
  return out;
}

export function isValidUserId(id) {
  return RE_USER_ID.test(String(id || ''));
}

/** 登录密码：创建时随机生成（用户裁决）。去掉易混淆字符，24 位足以防爆破。 */
const PW_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function makePassword(len = 24) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += PW_CHARS[bytes[i] % PW_CHARS.length];
  return out;
}

/* scrypt：64 字节派生键 + 16 字节盐。存储格式 `scrypt$<saltHex>$<hashHex>`，
   单个字符串便于落 JSON，也便于未来换算法时按前缀识别。 */
const SCRYPT_N = 16384;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N: SCRYPT_N });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let want;
  try {
    salt = Buffer.from(parts[1], 'hex');
    want = Buffer.from(parts[2], 'hex');
  } catch {
    return false;
  }
  if (salt.length !== 16 || want.length !== 64) return false;
  let got;
  try {
    got = crypto.scryptSync(String(password), salt, 64, { N: SCRYPT_N });
  } catch {
    return false;
  }
  return crypto.timingSafeEqual(got, want);
}

/** 会话令牌：32 字节随机 → 64 位小写 hex，放 httpOnly Cookie。 */
export function makeSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function isValidSessionToken(token) {
  return /^[0-9a-f]{64}$/.test(String(token || ''));
}

export const SESSION_COOKIE = 'foogle_sid';
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

/** 极简 Cookie 头解析（只要一个键，不引依赖）。 */
export function readCookie(req, name) {
  const raw = String(req?.headers?.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return part.slice(i + 1).trim();
      }
    }
  }
  return '';
}

/** 生成 Set-Cookie 值。Secure 由调用方按请求协议决定（反代下是 http）。 */
export function sessionCookie(token, { maxAgeMs = SESSION_TTL_MS, secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** 角色能力矩阵（服务端唯一判定来源；前端只用它做显隐，绝不当权限） */
export function can(user, action) {
  const role = user?.role || '';
  switch (action) {
    case 'users.read':
      return role === 'super' || role === 'admin';
    case 'users.create.super':
      return role === 'super';
    case 'users.create.admin':
      return role === 'super';
    case 'users.create.channel':
      return role === 'super' || role === 'admin';
    case 'users.role.change':
      return role === 'super';
    case 'users.delete':
      return role === 'super';
    case 'users.password.change':
      // 超管/管理员可重置任何账号密码；本人改自己的密码走 self 分支
      return role === 'super' || role === 'admin';
    case 'users.channel.password.read':
      // 账号管理里查看「渠道」账号的明文密码（2026-12-14 用户裁决）
      return role === 'super' || role === 'admin';
    case 'accounts.read':
      return role === 'super' || role === 'admin' || role === 'channel';
    case 'accounts.import':
      return role === 'super' || role === 'admin' || role === 'channel';
    case 'console':
      return role === 'super' || role === 'admin';
    case 'scan':
      return role === 'super' || role === 'admin' || role === 'channel';
    default:
      return false;
  }
}
