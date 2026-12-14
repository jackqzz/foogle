/* ------------------------------------------------------------------ *
 * 按日切分的时区工具（2026-12-14 用户裁决：扫码统计一律 UTC+8）
 * ------------------------------------------------------------------
 * 为什么不用 `new Date().setHours(0,0,0,0)`：
 * 那个走的是**服务器本地时区**。本机是 Asia/Shanghai 所以看着对，但部署到 UTC
 * 或别的时区的机器上，日界就会整体偏移 8 小时——同一天的扫码被切成两天，
 * 跨零点那 8 小时直接算错天。
 *
 * 这里的做法是标准的「位移后读 UTC 字段」：
 *   把时间戳加上 +8h，再用 getUTC*() 取年月日 → 得到的日期串恒等于 UTC+8 的日历日，
 *   与宿主机 TZ 无关。反向（日期串 → 当天 00:00 UTC+8 的毫秒）做减 8h。
 *
 * 纯函数、零依赖——scripts/test-qr-daily.js 直接单测。
 * ------------------------------------------------------------------ */

/** UTC+8 偏移（分钟）。用户裁决固定东八区，不跟服务器 TZ 走。 */
export const DAY_TZ_OFFSET_MIN = 8 * 60;
export const DAY_TZ_LABEL = 'UTC+8';
const OFFSET_MS = DAY_TZ_OFFSET_MIN * 60 * 1000;

const pad2 = (n) => String(n).padStart(2, '0');
const RE_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 时间戳 → UTC+8 日历日 'YYYY-MM-DD'。无效/缺省按当前时刻。 */
export function dayKeyOf(ts = Date.now()) {
  const n = Number(ts);
  const d = new Date(Number.isFinite(n) ? n + OFFSET_MS : Date.now() + OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** 'YYYY-MM-DD' 是否是真实存在的日期（拒绝 2026-02-31 / 2026-13-01 这类）。 */
export function isDayKey(s) {
  const m = RE_DAY.exec(String(s || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1970 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  // 用 Date.UTC 回读校验（月溢出会自动进位，回读不一致即非法）
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

/** 'YYYY-MM-DD'（UTC+8 日历日）→ 该日 00:00:00（UTC+8）的 epoch 毫秒。 */
export function dayStartMs(dayKey) {
  const m = RE_DAY.exec(String(dayKey || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - OFFSET_MS;
}

/** 'YYYY-MM-DD'（UTC+8）→ 该日 23:59:59.999（UTC+8）的 epoch 毫秒。 */
export function dayEndMs(dayKey) {
  const s = dayStartMs(dayKey);
  return Number.isFinite(s) ? s + 24 * 60 * 60 * 1000 - 1 : NaN;
}

/** 今天的 UTC+8 日期串。 */
export function todayKey() {
  return dayKeyOf(Date.now());
}

/** 相对今天（UTC+8）偏移 n 天的日期串，n 可为负。 */
export function dayKeyOffset(days = 0, baseTs = Date.now()) {
  return dayKeyOf(Number(baseTs) + Number(days) * 24 * 60 * 60 * 1000);
}

/** 闭区间 [from, to] 的日期串升序数组（含两端）。非法/倒序 → []。最多 maxDays 条。 */
export function dayKeyRange(from, to, maxDays = 400) {
  if (!isDayKey(from) || !isDayKey(to)) return [];
  const a = dayStartMs(from);
  const b = dayStartMs(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [];
  const out = [];
  const DAY = 24 * 60 * 60 * 1000;
  for (let t = a, i = 0; t <= b && i < maxDays; t += DAY, i++) out.push(dayKeyOf(t));
  return out;
}
