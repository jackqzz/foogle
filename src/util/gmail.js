/**
 * Gmail 地址规范化——身份比对的唯一正确姿势（2026-12-03 naoki19730528 实证）。
 *
 * Gmail 三条语义（仅适用 gmail.com/googlemail.com，别的提供商不许乱动）：
 *   1. 用户名里的点号无意义：naoki.19730528@gmail.com ≡ naoki19730528@gmail.com
 *      ——Google 界面展示的是注册时的规范形态（常带点），导入文本常不带点，
 *        裸字符串比对会把同一个号误判成「账号不一致」拒落盘/拒存 RT；
 *   2. 加号后缀无意义：foo+anything@gmail.com ≡ foo@gmail.com；
 *   3. googlemail.com ≡ gmail.com（同账号的历史别名域）。
 */
export function canonGoogleEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at <= 0) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain !== 'gmail.com') return `${local}@${domain}`;
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);
  local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

/** 两个邮箱是否同一个 Google 账号——凡身份比对必须走这里，禁止裸 === */
export function sameGoogleAccount(a, b) {
  return canonGoogleEmail(a) === canonGoogleEmail(b);
}
