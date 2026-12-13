/* ------------------------------------------------------------------ *
 * Roxy Browser Local API 客户端（接口形状与 adspower.js 完全一致，可互换）
 *
 * 与 AdsPower 的关键差异：
 *   - 鉴权用 `token` 头（不是 Bearer）；几乎所有接口要 workspaceId（先查一次缓存）
 *   - 窗口 = profile，标识是 dirId；建窗 POST /browser/create，改窗 /browser/mdf
 *   - open 返回 ws/http 写的是 127.0.0.1，但内核实际绑 0.0.0.0（官方支持 LAN 自动化），
 *     直接把主机部分替换成 API 所在机的 LAN 地址即可
 * ------------------------------------------------------------------ */

import { config } from './config.js';
import { logger } from './util/log.js';
import { parseProxy } from './proxy.js';

function cfg() {
  return config.roxy || {};
}

export function adsConfigured() {
  const c = cfg();
  return Boolean(c.baseUrl && c.apiKey);
}

export function roxyBase() {
  let b = String(cfg().baseUrl || '').trim();
  if (b && !/^https?:\/\//i.test(b)) b = `http://${b}`;
  return b.replace(/\/+$/, '');
}

export async function roxyRequest(path, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const url = `${roxyBase()}${path}`;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { token: cfg().apiKey, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal
    });
    const json = await res.json().catch(() => ({}));
    if (json.code !== 0) throw new Error(`Roxy ${path} 失败: ${json.msg || `HTTP ${res.status}`}`);
    return json.data ?? json;
  } finally {
    clearTimeout(t);
  }
}

/** 连通性探测（设置页「测试连通性」）：带显式 baseUrl/apiKey，不碰全局配置与 _wsId 缓存。
 *  打 workspace 接口（最轻的鉴权接口）——一次验掉 网络可达 + token 有效 + 有团队。 */
export async function roxyProbe({ baseUrl, apiKey, timeoutMs = 8000 } = {}) {
  let b = String(baseUrl || cfg().baseUrl || '').trim();
  if (!b) return { ok: false, error: '未配置 Roxy API 地址' };
  if (!/^https?:\/\//i.test(b)) b = `http://${b}`;
  b = b.replace(/\/+$/, '');
  const key = apiKey !== undefined ? String(apiKey) : String(cfg().apiKey || '');
  const t0 = Date.now();
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${b}/browser/workspace?page_index=1&page_size=1`, {
      headers: { token: key, 'content-type': 'application/json' },
      signal: ac.signal
    });
    const json = await res.json().catch(() => ({}));
    const ms = Date.now() - t0;
    if (json.code !== 0) return { ok: false, ms, error: json.msg || `HTTP ${res.status}`, detail: 'API 应答但业务码非 0（多半 key 不对）' };
    const ws = json.data?.rows?.[0];
    return { ok: true, ms, baseUrl: b, workspace: ws?.project_name || ws?.name || ws?.id || '', workspaces: json.data?.total ?? json.data?.rows?.length ?? 0 };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e.name === 'AbortError' ? `连接超时（>${timeoutMs}ms）` : String(e.cause?.code || e.message || e).slice(0, 160), detail: '网络层失败——地址/端口/路由不通' };
  } finally {
    clearTimeout(t);
  }
}

/* workspaceId 惰性缓存：所有窗口接口的必传项，只会读不会变 */
let _wsId = '';
export async function workspaceId() {
  if (_wsId) return _wsId;
  const data = await roxyRequest('/browser/workspace?page_index=1&page_size=1');
  const row = data?.rows?.[0];
  if (!row?.id) throw new Error('Roxy 里没有任何团队（workspace），请先在客户端建一个');
  _wsId = String(row.id);
  return _wsId;
}

/** 账号 proxy 串 → Roxy 代理字段（create/mdf 共用这一组命名） */
function toRoxyProxyFields(proxyRaw) {
  const p = proxyRaw ? parseProxy(proxyRaw) : null;
  if (!p) return { proxyMethod: 'custom', proxyCategory: 'noproxy' };
  const proto = String(p.protocol || 'http').toLowerCase();
  return {
    proxyMethod: 'custom',
    proxyCategory: proto.startsWith('socks') ? 'SOCKS5' : proto.toUpperCase(),
    host: p.host,
    port: String(p.port),
    proxyUserName: p.username || '',
    proxyPassword: p.password || ''
  };
}

export async function adsCreateProfile({ name, proxy, remark = '' }) {
  const ws = await workspaceId();
  const data = await roxyRequest('/browser/create', {
    method: 'POST',
    body: {
      workspaceId: ws,
      windowName: name,
      windowRemark: remark,
      coreType: 'Chrome',
      os: 'Windows',
      osVersion: '11',
      ...toRoxyProxyFields(proxy)
    }
  });
  // create 返回的 data 里直接带 dirId（或嵌一层），兼容两种形态
  const dirId = data?.dirId || data?.data?.dirId || '';
  if (!dirId) throw new Error(`创建窗口成功但拿不到 dirId: ${JSON.stringify(data).slice(0, 140)}`);
  return { profile_id: dirId };
}

/**
 * 拉取 Roxy 工作空间下的全部浏览器窗口（分页拉全，最多 1000 条），支持按窗口名称/备注/序号/dirId 过滤。
 * 返回标准项：[{ dirId, windowName, sortNum, remark, openStatus, hasProxy }]
 */
export async function adsListProfiles({ q = '' } = {}) {
  const ws = await workspaceId();
  const pageSize = 100;
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const data = await roxyRequest(
      `/browser/list?workspaceId=${encodeURIComponent(ws)}&page_index=${page}&page_size=${pageSize}`
    );
    const rows = Array.isArray(data) ? data : data?.rows || [];
    for (const r of rows) {
      if (!r?.dirId) continue;
      const pInfo = r.proxyInfo || {};
      const hasProxy = Boolean(
        (pInfo.host && pInfo.port) ||
        (pInfo.proxyCategory && String(pInfo.proxyCategory).toLowerCase() !== 'noproxy')
      );
      all.push({
        dirId: String(r.dirId),
        windowName: String(r.windowName || ''),
        sortNum: r.windowSortNum ?? null,
        remark: String(r.windowRemark || ''),
        openStatus: Number(r.openStatus || 0),
        hasProxy
      });
    }
    const total = Number(data?.total || 0);
    if (!rows.length || (total && all.length >= total) || rows.length < pageSize) break;
  }
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return all;
  return all.filter(
    (w) =>
      w.windowName.toLowerCase().includes(needle) ||
      w.remark.toLowerCase().includes(needle) ||
      String(w.sortNum ?? '').includes(needle) ||
      w.dirId.toLowerCase().includes(needle)
  );
}

export async function adsUpdateProxy(profileId, proxy) {
  const ws = await workspaceId();
  return roxyRequest('/browser/mdf', {
    method: 'POST',
    body: { workspaceId: ws, dirId: profileId, ...toRoxyProxyFields(proxy) }
  });
}

export async function adsStartBrowser(profileId, { headless = false, extraArgs = [] } = {}) {
  // Roxy 内核自己绑 0.0.0.0 且端口由它分配——不需要 AdsPower 那套固定端口+portproxy 转发
  const ws = await workspaceId();
  const data = await roxyRequest('/browser/open', {
    method: 'POST',
    body: {
      workspaceId: ws,
      dirId: profileId,
      headless: Boolean(headless),
      forceOpen: false,
      // 关键：Roxy 用的是原生 Chrome 内核，这个参数真实生效（AdsPower 改版内核会封死它）。
      // 绑 0.0.0.0 后 LAN 直连调试端口，无需 AdsPower 那套 portproxy 转发。
      args: ['--remote-debugging-address=0.0.0.0', ...extraArgs]
    },
    timeoutMs: 60000
  });
  // data.http = "127.0.0.1:52314"；替换主机为 LAN 地址
  const httpEp = String(data?.http || '');
  const port = Number(httpEp.split(':').pop()) || 0;
  if (!port) throw new Error(`开窗成功但拿不到调试端口: ${JSON.stringify(data).slice(0, 140)}`);
  const host = new URL(roxyBase()).hostname;
  return {
    debugPort: port,
    ws: data.ws || '',
    pid: data.pid || 0,
    cdpEndpoint: `http://${host}:${port}`
  };
}

export async function adsStopBrowser(profileId) {
  return roxyRequest('/browser/close', {
    method: 'POST',
    body: { dirId: profileId }
  }).catch((e) => {
    logger.dim(`Roxy close 异常（忽略）: ${e.message}`);
    return null;
  });
}

/** 删除窗口环境（2026-12-14 母号真删除连窗清）：dirIds 数组为主，旧版只认 dirId 时回落。 */
export async function adsDeleteProfile(profileId) {
  const ws = await workspaceId();
  try {
    return await roxyRequest('/browser/delete', {
      method: 'POST',
      body: { workspaceId: ws, dirIds: [profileId] }
    });
  } catch {
    return await roxyRequest('/browser/delete', {
      method: 'POST',
      body: { workspaceId: ws, dirId: profileId }
    });
  }
}

/** 在跑环境的 CDP http 端点（拿不到返回 ''）：复用/接管代替重启用 */
export async function adsActiveEndpoint(profileId) {
  try {
    const ws = await workspaceId();
    const data = await roxyRequest(
      `/browser/connection_info?workspaceId=${encodeURIComponent(ws)}&dirIds=${encodeURIComponent(profileId)}`
    );
    const rows = Array.isArray(data) ? data : data?.rows || [];
    const row = rows.find?.((r) => String(r.dirId) === String(profileId)) || rows[0];
    const port = Number(String(row?.http || '').split(':').pop()) || 0;
    if (!port) return '';
    const host = new URL(roxyBase()).hostname;
    return `http://${host}:${port}`;
  } catch {
    return '';
  }
}

export async function adsIsActive(profileId) {
  // connection_info 报每个窗口的连接状态；查不到/报错一律当不在跑
  try {
    const ws = await workspaceId();
    const data = await roxyRequest(
      `/browser/connection_info?workspaceId=${encodeURIComponent(ws)}&dirIds=${encodeURIComponent(profileId)}`
    );
    const rows = Array.isArray(data) ? data : data?.rows || [];
    const row = rows.find?.((r) => String(r.dirId) === String(profileId)) || rows[0];
    return Boolean(row && (row.status === 'open' || row.opened === true || Number(row.pid) > 0));
  } catch {
    return false;
  }
}

/** 与 adspower.js 同名同语义：CDP 就绪轮询 */
export async function adsWaitCdp(cdpEndpoint, { timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 2500);
      const res = await fetch(`${cdpEndpoint}/json/version`, { signal: ac.signal }).finally(() => clearTimeout(t));
      if (res.ok) return true;
      lastErr = `HTTP ${res.status}`;
    } catch (e) {
      lastErr = String(e?.cause?.code || e.message || e).slice(0, 60);
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error(`CDP ${cdpEndpoint} ${Math.round(timeoutMs / 1000)}s 内未就绪（最后: ${lastErr}）`);
}
