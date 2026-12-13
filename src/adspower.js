/* ------------------------------------------------------------------ *
 * AdsPower Local API 客户端
 *
 * 与 sidecar 模式的职责划分：
 *   - 浏览器进程创建/回收、指纹生成与注入、profile 存储 —— 全部交给 AdsPower 主机
 *   - 我们只持有「账号 → adsProfileId」的映射，launch 时 start + connectOverCDP
 *
 * 注意：浏览器运行在 AdsPower 主机上（baseUrl 那台机器），debug_port 也是那台
 * 机器上的端口，CDP 连接必须走 LAN 地址而不是 127.0.0.1。
 * ------------------------------------------------------------------ */

import { config } from './config.js';
import { logger } from './util/log.js';
import { parseProxy } from './proxy.js';

function cfg() {
  return config.adspower || {};
}

export function adsConfigured() {
  const c = cfg();
  return Boolean(c.baseUrl && c.apiKey);
}

/** 规范化 baseUrl：补 scheme、去尾斜杠 */
export function adsBase() {
  let b = String(cfg().baseUrl || '').trim();
  if (b && !/^https?:\/\//i.test(b)) b = `http://${b}`;
  return b.replace(/\/+$/, '');
}

/** API 请求封装。AdsPower 限流敏感（不带 key 直接 Too many request），统一带 Bearer */
export async function adsRequest(path, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const url = `${adsBase()}${path}`;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg().apiKey}`,
        'content-type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal
    });
    const json = await res.json().catch(() => ({}));
    if (json.code !== 0) {
      throw new Error(`AdsPower ${path} 失败: ${json.msg || `HTTP ${res.status}`}`);
    }
    return json.data ?? json;
  } finally {
    clearTimeout(t);
  }
}

/** 账号 proxy 串 → AdsPower user_proxy_config；无代理 = no_proxy（直连） */
export function toAdsProxyConfig(proxyRaw) {
  if (!proxyRaw) return { proxy_soft: 'no_proxy' };
  const p = parseProxy(proxyRaw);
  if (!p) return { proxy_soft: 'no_proxy' };
  const type = String(p.protocol || 'http').toLowerCase().replace('socks5h', 'socks5');
  return {
    proxy_soft: 'other',
    proxy_type: type,
    proxy_host: p.host,
    proxy_port: String(p.port),
    proxy_user: p.username || '',
    proxy_password: p.password || ''
  };
}

/**
 * 建环境。name 用账号邮箱（AdsPower 侧排重/排查都靠它）；
 * 指纹刻意只给最小配置——其余全交 AdsPower 默认随机，不在我们这侧固化任何指纹值。
 */
export async function adsCreateProfile({ name, proxy, remark = '' }) {
  const data = await adsRequest('/api/v2/browser-profile/create', {
    method: 'POST',
    body: {
      name,
      remark,
      group_id: '0',
      user_proxy_config: toAdsProxyConfig(proxy),
      fingerprint_config: {
        automatic_timezone: '1',
        webrtc: 'proxy',
        flash: 'block',
        scan_port_type: '1'
      }
    }
  });
  if (!data?.profile_id) throw new Error('创建环境成功但响应里没有 profile_id');
  return data;
}

/** 更新环境代理（账号换代理/解绑后同步） */
export async function adsUpdateProxy(profileId, proxy) {
  return adsRequest('/api/v2/browser-profile/update', {
    method: 'POST',
    body: { profile_id: profileId, user_proxy_config: toAdsProxyConfig(proxy) }
  });
}

/**
 * 启动浏览器，返回 { debugPort, ws, cdpEndpoint }。
 * cdpEndpoint 是 playwright connectOverCDP 要用的 http 端点（注意是 AdsPower 主机地址）。
 * launch_args：对齐 sidecar 的窗口行为（关密码气泡、关通知）。
 */
export async function adsStartBrowser(profileId, { headless = false, debugPort = 0 } = {}) {
  // debugPort：跨机自动化必须固定端口。AdsPower 默认随机分配且 Chrome 只绑 127.0.0.1，
  // LAN 够不着；我们指定固定端口 + Windows 侧一次性配好 netsh portproxy 静态转发即可。
  const launchArgs = ['--disable-notifications', '--disable-features=PasswordLeakDetection'];
  if (debugPort) launchArgs.push(`--remote-debugging-port=${debugPort}`);
  const data = await adsRequest('/api/v2/browser-profile/start', {
    method: 'POST',
    body: {
      profile_id: profileId,
      headless: headless ? '1' : '0',
      last_opened_tabs: '1',
      proxy_detection: '1',
      password_filling: '0',
      password_saving: '0',
      cdp_mask: '1',
      launch_args: launchArgs
    },
    timeoutMs: 60000
  });
  // 端口仲裁：优先用响应上报值；但我们本来就传了固定端口时，上报缺失/为空不代表失败
  // （重启抢跑、已运行重开等场景 AdsPower 会省掉 debug_port 字段）——固定端口我们自己就知道。
  const port = Number(data?.debug_port) || debugPort || 0;
  if (!port) throw new Error(`启动成功但拿不到 debug_port: ${JSON.stringify(data).slice(0, 120)}`);
  const host = new URL(adsBase()).hostname;
  return {
    debugPort: port,
    ws: data.ws || {},
    cdpEndpoint: `http://${host}:${port}`
  };
}

export async function adsStopBrowser(profileId) {
  return adsRequest('/api/v2/browser-profile/stop', {
    method: 'POST',
    body: { profile_id: profileId }
  }).catch((e) => {
    logger.dim(`AdsPower stop 异常（忽略）: ${e.message}`);
    return null;
  });
}

/** 删除窗口环境（2026-12-14 母号真删除连窗清）：v1 user/delete 为主，v2 profile 删除接口回落。 */
export async function adsDeleteProfile(profileId) {
  try {
    return await adsRequest('/api/v1/user/delete', {
      method: 'POST',
      body: { user_ids: [profileId] }
    });
  } catch {
    return await adsRequest('/api/v2/browser-profile/delete', {
      method: 'POST',
      body: { profile_id: profileId }
    });
  }
}

/** 在跑环境的 CDP http 端点（拿不到返回 ''）：复用/接管代替重启用 */
export async function adsActiveEndpoint(profileId) {
  try {
    const data = await adsRequest(`/api/v1/browser/active?user_id=${encodeURIComponent(profileId)}`);
    if (String(data?.status || '').toLowerCase() !== 'active') return '';
    let port = Number(data?.debug_port) || 0;
    if (!port) {
      const m = String(data?.ws?.puppeteer || data?.ws?.selenium || '').match(/:(\d+)/);
      port = m ? Number(m[1]) : 0;
    }
    if (!port) return '';
    const host = new URL(adsBase()).hostname;
    return `http://${host}:${port}`;
  } catch {
    return '';
  }
}

/** 查询环境是否在跑（用于启动前判重） */
export async function adsIsActive(profileId) {
  // 注意：active 只有 v1 GET 形态，v2 POST 在这台 50325 上实测 404（v2 的 create/start/stop 都在，唯独它缺）
  try {
    const data = await adsRequest(`/api/v1/browser/active?user_id=${encodeURIComponent(profileId)}`);
    return String(data?.status || '').toLowerCase() === 'active';
  } catch {
    return false;
  }
}

/** CDP 端口就绪等待：start API 返回时 Chrome 进程刚拉起，调试端口还没监听，
 *  直接 connectOverCDP 会吃 ECONNRESET。轮询 /json/version 直到 200。 */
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

export async function adsListProfiles({ q = '' } = {}) {
  if (!adsConfigured()) return [];
  const data = await adsRequest('/api/v1/user/list?page=1&page_size=100').catch(() => ({ list: [] }));
  const list = Array.isArray(data?.list) ? data.list : [];
  const mapped = list
    .filter((r) => r?.user_id)
    .map((r) => ({
      dirId: String(r.user_id),
      windowName: String(r.name || ''),
      sortNum: r.serial_number ?? null,
      remark: String(r.remark || ''),
      openStatus: 0,
      hasProxy: Boolean(r.user_proxy_config && r.user_proxy_config.proxy_soft !== 'no_proxy')
    }));
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return mapped;
  return mapped.filter(
    (w) => w.windowName.toLowerCase().includes(needle) || w.remark.toLowerCase().includes(needle) || w.dirId.toLowerCase().includes(needle)
  );
}
