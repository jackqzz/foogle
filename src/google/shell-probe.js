/**
 * Cloud Shell 解锁状态协议检测（2026-12-11 用户裁决走反重力 RT 方案）
 * GET cloudshell.googleapis.com/v1/users/me/environments/default
 * ——官方 API Bearer 认证，不开浏览器不依赖 cookie，秒级出结果。
 * 全程链式代理（国内直连 googleapis 不通——与反重力探针同一条隧道基建）。
 * 语义：200=已解锁 · 403=未解锁/风控 · 404=环境未建 · 401=scope 不含 cloud-platform
 */
import { refreshAccessToken, tunneledGet, proxiesFor } from './antigravity.js';
import { getPoolContainer } from '../store.js';
import { parseProxy } from '../proxy.js';

/* 出口代理解析（2026-12-11）：chainTunnel 无直连路径，exit 必需——
   池子号代理在容器上不在账号上，按 account.proxy → 池代理顺序解析 */
function exitProxyFor(account) {
  if (account?.proxy) return account.proxy;
  if (account?.poolContainerId) {
    const pc = getPoolContainer(account.poolContainerId);
    if (pc?.proxy) return pc.proxy;
  }
  return '';
}

export async function probeShellByRt(refreshToken, account, { timeoutMs = 15000 } = {}) {
  const exitRaw = exitProxyFor(account);
  if (!exitRaw) return { state: 'unknown', detail: '无出口代理（协议检测必经代理隧道，直连不可达）' };
  /* proxiesFor 只认 account.proxy——池代理场景显式注入解析结果 */
  const effAccount = { ...(account || {}), proxy: exitRaw };
  const tok = await refreshAccessToken(refreshToken, effAccount).catch((e) => ({ detail: String(e.message || e) }));
  const accessToken = tok?.accessToken || '';
  if (!accessToken) return { state: 'unknown', detail: `RT 换 token 失败: ${tok?.detail || '无 access_token'}` };

  const r = await tunneledGet(
    'cloudshell.googleapis.com',
    '/v1/users/me/environments/default',
    { authorization: `Bearer ${accessToken}` },
    proxiesFor(effAccount),
    timeoutMs
  ).catch((e) => ({ status: 0, text: String(e.message || e) }));

  if (r.status === 200) {
    const envState = r.json?.state || '';
    return { state: 'clean', detail: `环境在线（API state=${envState || '?'}）`, envState };
  }
  if (r.status === 404) return { state: 'unknown', detail: '环境未创建（未跑过 shell 流程或未验证）' };
  if (r.status === 401) return { state: 'unknown', detail: 'token 被拒（scope 可能不含 cloud-platform）' };
  if (r.status === 403) {
    const low = (r.text || '').toLowerCase();
    const tag = /verif|identity/.test(low) ? '验证门' : /abuse|tos|violation/.test(low) ? '风控/TOS' : '403';
    return { state: 'verify', detail: `未解锁（${tag}: ${(r.text || '').slice(0, 90)}）` };
  }
  return { state: 'unknown', detail: `HTTP ${r.status}: ${(r.text || '').slice(0, 80)}` };
}
