import net from 'node:net';
import tls from 'node:tls';

/* ------------------------------------------------------------------ *
 * 代理串解析。常见写法全部兼容：
 *   http://user:pass@1.2.3.4:8080
 *   socks5://user:pass@1.2.3.4:1080
 *   1.2.3.4:8080                 （无认证）
 *   1.2.3.4:8080:user:pass       （代理商常见的 IP:PORT:USER:PASS）
 *   user:pass@1.2.3.4:8080
 * ------------------------------------------------------------------ */
/* 已知边界（实测见 scripts/test-proxy-plan.js 的「解析边界」段，均按原样保留）：
 *   - 裸 IPv6（2001:db8::1:8080）与方括号写法（[2001:db8::1]:8080）：按 ':' 切后端口是
 *     NaN，整体返回 null —— 不会悄悄把 host 当对。
 *   - 缺端口的 'http://1.2.3.4' 返回 null（不补 80/443）。
 *   - 三段式 '1.2.3.4:8080:user' 会把 user 当用户名、密码为空，hasAuth 仍为 true。
 * 解析失败时 planProxy（src/proxy-plan.js）会判成「代理串无法解析」拒绝启动，
 * 不再出现「有代理却走了直连」。 */
export function parseProxy(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  let protocol = 'http';
  let rest = raw;

  const scheme = raw.match(/^(https?|socks5h?|socks4):\/\//i);
  if (scheme) {
    protocol = scheme[1].toLowerCase();
    rest = raw.slice(scheme[0].length);
  }

  let username = '';
  let password = '';
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const cred = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const ci = cred.indexOf(':');
    if (ci === -1) username = decodeURIComponent(cred);
    else {
      username = decodeURIComponent(cred.slice(0, ci));
      password = decodeURIComponent(cred.slice(ci + 1));
    }
  }

  let host = '';
  let port = 0;
  const viaSlash = rest.split('/')[0];

  if (viaSlash.includes(':')) {
    const parts = viaSlash.split(':');
    host = parts[0];
    port = Number(parts[1]);
    if (parts.length >= 4 && !username) {
      username = parts[2];
      password = parts.slice(3).join(':');
    } else if (parts.length === 3 && !username) {
      username = parts[2];
    }
  } else {
    host = viaSlash;
  }

  if (!host || !port) return null;
  if (protocol === 'socks5h') protocol = 'socks5';
  if (protocol === 'https') protocol = 'http'; // Playwright 只接受 http/socks

  const server = `${protocol}://${host}:${port}`;
  return {
    raw,
    protocol,
    server,
    host,
    port,
    username: username || undefined,
    password: password || undefined,
    hasAuth: Boolean(username)
  };
}

export function toPlaywrightProxy(parsed) {
  if (!parsed) return undefined;
  const out = { server: parsed.server };
  if (parsed.username) {
    out.username = parsed.username;
    out.password = parsed.password || '';
  }
  return out;
}

export function maskProxy(parsed) {
  if (!parsed) return '';
  return `${parsed.protocol}://${parsed.host}:${parsed.port}${parsed.hasAuth ? ` (${parsed.username}:***)` : ''}`;
}

/* ------------------------------------------------------------------ *
 * 连通性体检：自己实现 CONNECT / SOCKS5 握手，不依赖第三方库。
 * ------------------------------------------------------------------ */
function withTimeout(promise, ms, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms))
  ]);
}

function connectRaw(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const done = (err) => {
      sock.removeAllListeners('error');
      sock.removeAllListeners('connect');
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(sock);
    };
    sock.setTimeout(timeoutMs, () => done(new Error('TCP 连接超时')));
    sock.once('connect', () => {
      sock.setTimeout(0);
      done(null);
    });
    sock.once('error', (e) => done(new Error(`TCP 连接失败: ${e.message}`)));
  });
}

async function httpConnectTunnel(parsed, targetHost, targetPort, timeoutMs, preSocket = null) {
  const sock = preSocket || (await connectRaw(parsed.host, parsed.port, timeoutMs));
  await new Promise((resolve, reject) => {
    let buf = '';
    // connectRaw 成功后 sock.setTimeout(0) 已禁用 socket 超时——CONNECT 响应等待必须自带定时器，
    // 否则对端「接受 TCP 但永不应答」会把 chainTunnel 挂死（上层所有调用一起卡死）。
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch { /* ignore */ }
      reject(new Error(`代理 CONNECT 响应超时 ${timeoutMs}ms`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        clearTimeout(timer);
        sock.removeListener('data', onData);
        const status = buf.split('\r\n')[0] || '';
        const code = Number((status.match(/\s(\d{3})\s/) || [])[1]);
        if (code === 200) resolve();
        else reject(new Error(`代理 CONNECT 拒绝: ${status.trim()}`));
      }
    };
    sock.on('data', onData);
    sock.once('error', (e) => { clearTimeout(timer); reject(new Error(`代理隧道错误: ${e.message}`)); });
    sock.once('close', () => { clearTimeout(timer); reject(new Error('代理连接被关闭（CONNECT 未应答）')); });
    const auth = parsed.hasAuth
      ? `Proxy-Authorization: Basic ${Buffer.from(`${parsed.username}:${parsed.password || ''}`).toString('base64')}\r\n`
      : '';
    sock.write(
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`
    );
  });
  return sock;
}

async function socks5Tunnel(parsed, targetHost, targetPort, timeoutMs, preSocket = null) {
  // preSocket：链式代理时第一跳已建好的流（此时不再向 parsed.host 发起 TCP，直接在其上做 SOCKS5 握手）
  const sock = preSocket || (await connectRaw(parsed.host, parsed.port, timeoutMs));
  /* 带残量的缓冲读取器：服务器经常把 greeting/connect 响应或后续数据合在一个
     TCP 包里推过来，朴素 readN 会把超读的字节吞掉，下一段永远等不到 → 挂死。
     这里统一进队列，readN 精确消费 n 字节，残量留给下一棒。
     （这也是链式第二跳能成立的唯一原因——第一棒残量必须活到第二棒） */
  const pending = [];
  let buffered = Buffer.alloc(0);
  const pump = () => {
    while (pending.length) {
      const { n, resolve } = pending[0];
      if (buffered.length < n) return;
      const out = buffered.subarray(0, n);
      buffered = buffered.subarray(n);
      pending.shift();
      resolve(out);
    }
  };
  const pumpListener = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    pump();
  };
  sock.on('data', pumpListener);
  const readN = (n) =>
    new Promise((resolve, reject) => {
      const entry = { n, resolve: null };
      // TCP 已通但对端永不回 SOCKS5 字节（死代理半开连接）时必须有自deadline——
      // socket 超时在 connectRaw 里已被 setTimeout(0) 关掉，'timeout' 事件永远不会来。
      const timer = setTimeout(() => {
        const i = pending.indexOf(entry);
        if (i !== -1) pending.splice(i, 1);
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error(`SOCKS5 握手超时 ${timeoutMs}ms`));
      }, timeoutMs);
      entry.resolve = (b) => { clearTimeout(timer); resolve(b); };
      pending.push(entry);
      pump();
      sock.once('error', (e) => { clearTimeout(timer); reject(new Error(`SOCKS 错误: ${e.message}`)); });
      sock.once('close', () => { clearTimeout(timer); reject(new Error('SOCKS 连接被关闭（握手未完成）')); });
      sock.once('timeout', () => { clearTimeout(timer); reject(new Error('SOCKS 握手超时')); });
    });

  const methods = parsed.hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  sock.write(methods);
  const greet = await readN(2);
  if (greet[0] !== 0x05) throw new Error('不是 SOCKS5 代理');

  if (greet[1] === 0x02) {
    const u = Buffer.from(parsed.username || '');
    const p = Buffer.from(parsed.password || '');
    const auth = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
    sock.write(auth);
    const res = await readN(2);
    if (res[1] !== 0x00) throw new Error('SOCKS5 认证失败');
  } else if (greet[1] === 0xff) {
    throw new Error('SOCKS5 不接受任何认证方式');
  }

  const hostBuf = Buffer.from(targetHost);
  const req = Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
    hostBuf,
    Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
  ]);
  sock.write(req);
  const head = await readN(4);
  if (head[1] !== 0x00) throw new Error(`SOCKS5 CONNECT 失败 code=${head[1]}`);
  const atyp = head[3];
  if (atyp === 0x01) await readN(4 + 2);
  else if (atyp === 0x03) {
    const l = await readN(1);
    await readN(l[0] + 2);
  } else if (atyp === 0x04) await readN(16 + 2);
  sock.removeListener('data', pumpListener);
  for (const waiter of pending.splice(0)) waiter.resolve(Buffer.alloc(0));
  return sock;
}

function rawHttpGet(stream, host, path) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx !== -1) {
        stream.removeListener('data', onData);
        const head = buf.slice(0, idx);
        const body = buf.slice(idx + 4);
        resolve({ head, body });
      }
    };
    stream.on('data', onData);
    stream.once('error', (e) => reject(new Error(`读取失败: ${e.message}`)));
    stream.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
  });
}

function bodyText(body) {
  // 只关心短 JSON，chunked 解码做最小实现
  const lower = body;
  const m = lower.match(/\r\n([0-9a-f]{1,4})\r\n([\s\S]*)/i);
  if (m) return m[2];
  return body;
}

export function extractIp(text) {
  if (!text) return '';
  try {
    const j = JSON.parse(text);
    if (j && j.ip) return String(j.ip);
    if (j && j.query) return String(j.query);
  } catch {
    /* 不是 JSON，走正则 */
  }
  const m = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  if (m) return m[0];
  const m6 = text.match(/\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\b/i);
  return m6 ? m6[0] : '';
}

/**
 * 通过代理访问 url，返回出口 IP 等信息。
 * @returns {Promise<{ok:boolean, ip?:string, ms:number, error?:string}>}
 */
/** 单跳隧道：按协议选 SOCKS5 或 HTTP CONNECT；preSocket 用于链式第二跳 */
function tunnelVia(parsed, targetHost, targetPort, timeoutMs, preSocket = null) {
  return parsed.protocol === 'socks5' || parsed.protocol === 'socks4'
    ? socks5Tunnel(parsed, targetHost, targetPort, timeoutMs, preSocket)
    : httpConnectTunnel(parsed, targetHost, targetPort, timeoutMs, preSocket);
}

/**
 * 链式隧道：本机 → [一级 upstream] → 二级 exit → target。
 * upstream 为 null 时退化为单跳（直连 exit）。
 * 两级各自可以是 socks5/http 任意组合：第一跳终点是「二级代理的 host:port」，
 * 然后在已打通的流上做第二跳协议握手到最终目标。
 */
export async function chainTunnel(exit, upstream, targetHost, targetPort, timeoutMs) {
  if (!upstream) return tunnelVia(exit, targetHost, targetPort, timeoutMs);
  const hop1 = await tunnelVia(upstream, exit.host, exit.port, timeoutMs);
  try {
    return await tunnelVia(exit, targetHost, targetPort, timeoutMs, hop1);
  } catch (e) {
    try { hop1.destroy(); } catch { /* ignore */ }
    throw e;
  }
}

export async function checkProxy(parsed, { url = 'http://api.ipify.org/?format=json', timeoutMs = 12000, upstream = null } = {}) {
  const opts_upstream = upstream;
  if (!parsed) return { ok: false, ms: 0, error: '未配置代理' };
  const started = Date.now();
  let sock = null;
  try {
    const u = new URL(url);
    const targetPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const path = `${u.pathname}${u.search || ''}`;
    sock = await withTimeout(
      chainTunnel(parsed, opts_upstream || null, u.hostname, targetPort, timeoutMs),
      timeoutMs,
      '链式隧道'
    );

    let stream = sock;
    if (u.protocol === 'https:') {
      stream = await withTimeout(
        new Promise((resolve, reject) => {
          const t = tls.connect({ socket: sock, servername: u.hostname }, () => resolve(t));
          t.once('error', (e) => reject(new Error(`TLS 失败: ${e.message}`)));
        }),
        timeoutMs,
        'TLS 握手'
      );
    }
    const { body } = await withTimeout(rawHttpGet(stream, u.hostname, path), timeoutMs, 'HTTP 请求');
    const ip = extractIp(bodyText(body));
    if (!ip) return { ok: false, ms: Date.now() - started, error: '代理可达但未取到出口 IP' };
    return { ok: true, ip, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e.message };
  } finally {
    try {
      if (sock) sock.destroy();
    } catch {
      /* ignore */
    }
  }
}

/** 代理归属地（国家码 + 时区），用于让指纹与出口 IP 对齐 */
export async function checkProxyGeo(parsed, { timeoutMs = 12000, upstream = null } = {}) {
  const started = Date.now();
  let sock = null;
  try {
    const host = 'ip-api.com';
    const path = '/json/?fields=status,countryCode,timezone,query';
    sock = await withTimeout(chainTunnel(parsed, upstream, host, 80, timeoutMs), timeoutMs, '链式隧道');
    const { body } = await withTimeout(rawHttpGet(sock, host, path), timeoutMs, 'HTTP 请求');
    const j = JSON.parse(bodyText(body));
    if (j.status !== 'success') throw new Error(j.message || 'ip-api 查询失败');
    return { ok: true, ip: j.query, country: j.countryCode, timezone: j.timezone, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e.message, ms: Date.now() - started };
  } finally {
    try {
      if (sock) sock.destroy();
    } catch {
      /* ignore */
    }
  }
}
