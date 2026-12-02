import crypto from 'node:crypto';

/** 稳定 32bit 种子：同一账号每次生成同一指纹 */
export function seed32(input) {
  const h = crypto.createHash('sha256').update(String(input)).digest();
  return h.readUInt32BE(0);
}

export function slugSeed(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 16);
}

/** mulberry32：同一 seed 得到同一序列，保证可复现 */
export function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick(rand, arr) {
  return arr[Math.floor(rand() * arr.length) % arr.length];
}

export function randInt(rand, min, max) {
  return min + Math.floor(rand() * (max - min + 1));
}

export function shuffle(rand, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
