/**
 * laoshiren 短信代发 API 客户端（2026-12-15）
 * 文档：https://redeem.laoshirenvip.com/docs/sms-api.zh-CN.md（v1.3.3）
 *
 * 语义：把谷歌验证页的二维码截图 / g.co/verify 短链交给它，
 * 它分配美国实体卡号码代发短信并回报 google_result（verified/failed/unknown）。
 *
 * 契约要点：
 * - Authorization: Bearer smsk_live_/smsk_test_ Key；测试 Key 全模拟不扣钱
 * - request_no 幂等：同号重试返回同一任务不重复扣；换码要用新 request_no 或 resend
 * - 计费：号码分配即扣 1 次；同任务首发+重发共 5 次，间隔 ≥30s，号码 24h 有效
 * - google_result 通常发短信后 ~20s 出，最晚 ~150s
 * - 非 200 = 请求被拒（没建任务不扣）；200 但 state=failed = 分配前失败也不扣
 * - 429/5xx 按 Retry-After 用同一 request_no 重试
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const LAOSHI_BASE = 'https://redeem.laoshirenvip.com/api/sms/v1';

/** config.smsSend 是否达到接管条件：enabled + apiKey + autoSend !== false */
export function smsSendReady(cfg) {
  return Boolean(cfg?.enabled && String(cfg.apiKey || '').trim() && cfg.autoSend !== false);
}

export class LaoshiSms {
  constructor({ apiKey = '', baseUrl = LAOSHI_BASE, submitTimeoutMs = 120_000 } = {}) {
    this.base = String(baseUrl || LAOSHI_BASE).replace(/\/+$/, '');
    this.key = String(apiKey || '').trim();
    this.submitTimeoutMs = submitTimeoutMs;
  }

  /** 统一请求：429/5xx/网络异常按 Retry-After 重试（request_no 幂等，安全重发）。 */
  async call(method, path, body, { retries = 3, timeoutMs = this.submitTimeoutMs } = {}) {
    for (let i = 0; i <= retries; i++) {
      let res;
      try {
        res = await fetch(`${this.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.key}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (e) {
        if (i < retries) { await sleep(1500 * (i + 1)); continue; }
        return { status: 0, body: { ok: false, error_code: 'network_error', error_message: String(e.message || e) } };
      }
      let json = null;
      try { json = await res.json(); } catch { /* 非 JSON 响应 */ }
      if ((res.status === 429 || res.status >= 500) && i < retries) {
        const ra = Number(res.headers.get('retry-after')) || 2 * (i + 1);
        await sleep(Math.min(ra, 30) * 1000);
        continue;
      }
      return { status: res.status, body: json || { ok: false, error_code: 'bad_response' } };
    }
  }

  /** 建任务。payload 三选一：verifyUrl（优先）| qrImage(png base64) | {to,content} 手动模式 */
  createTask({ requestNo, verifyUrl, qrImage, to, content }) {
    const body = { request_no: requestNo };
    if (verifyUrl) body.verify_url = verifyUrl;
    else if (qrImage) body.qr_image = qrImage;
    else { body.to = to; body.content = content; }
    return this.call('POST', '/tasks', body);
  }

  /** 重发：必须带客户新拿到的码（旧码已被谷歌作废）。号码复用不另扣次数。 */
  resendTask(taskId, { verifyUrl, qrImage, forceResend = false }) {
    const body = {};
    if (verifyUrl) body.verify_url = verifyUrl;
    else if (qrImage) body.qr_image = qrImage;
    if (forceResend) body.force_resend = true;
    return this.call('POST', `/tasks/${encodeURIComponent(taskId)}/resend`, body);
  }

  getTask(taskId) {
    return this.call('GET', `/tasks/${encodeURIComponent(taskId)}`, undefined, { retries: 2, timeoutMs: 30_000 });
  }

  balance() {
    return this.call('GET', '/balance', undefined, { retries: 1, timeoutMs: 30_000 });
  }
}
