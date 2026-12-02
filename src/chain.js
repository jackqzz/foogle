/* ------------------------------------------------------------------ *
 * 链式代理中继：本机（mac）起一个无认证 SOCKS5 服务，把每条连接按
 *   客户端 → 本中继 → 一级代理(upstream) → 二级代理(exit) → 目标
 * 的链路转发。指纹浏览器（Roxy 窗口，跑在 Windows 上）只需要填一个
 * 普通单代理 socks5://<mac-ip>:<port>，链式细节对它完全透明。
 *
 * 为什么中继放在 mac：浏览器在 LAN 内的 Windows 上，mac 可达；
 * 而一级代理只有国内本机能直连，链路第一跳必须从这里发出。
 * ------------------------------------------------------------------ */

import net from 'node:net';
import { chainTunnel } from './proxy.js';
import { parseProxy } from './proxy.js';
import { logger } from './util/log.js';

/** SOCKS5(no-auth) 中继服务器。返回 { port, close, connections } */
export function createChainRelay({ exitProxy, upstreamProxy, timeoutMs = 20000 }) {
  const exit = typeof exitProxy === 'string' ? parseProxy(exitProxy) : exitProxy;
  const upstream = upstreamProxy ? (typeof upstreamProxy === 'string' ? parseProxy(upstreamProxy) : upstreamProxy) : null;
  if (!exit) throw new Error('relay 需要有效的二级代理');

  const server = net.createServer((client) => {
    client.once('data', (hello) => {
      // ---- SOCKS5 协商：只回 no-auth ----
      if (hello.length < 3 || hello[0] !== 0x05) return void client.destroy();
      client.write(Buffer.from([0x05, 0x00]));
      client.once('data', async (req) => {
        try {
          // ---- CONNECT 请求解析：VER CMD RSV ATYP ADDR PORT ----
          if (req.length < 7 || req[1] !== 0x01) {
            client.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); // command not supported
            return;
          }
          let host;
          let off;
          if (req[3] === 0x01) { host = [...req.slice(4, 8)].join('.'); off = 8; }
          else if (req[3] === 0x03) { const len = req[4]; host = req.slice(5, 5 + len).toString(); off = 5 + len; }
          else if (req[3] === 0x04) { host = req.slice(4, 16).toString('hex').match(/.{1,4}/g).join(':'); off = 16; }
          else { client.destroy(); return; }
          const port = req.readUInt16BE(off);

          const upstreamStream = await chainTunnel(exit, upstream, host, port, timeoutMs);
          // 成功：BND 字段全零即可（客户端不校验）
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstreamStream).pipe(client);
          client.on('error', () => upstreamStream.destroy());
          upstreamStream.on('error', () => client.destroy());
        } catch (e) {
          // host unreachable(0x04) 回给浏览器，比静默断开好排查
          try {
            client.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          } catch { /* ignore */ }
          logger.dim(`[chain-relay] 建链失败: ${String(e.message || e).slice(0, 100)}`);
        }
      });
    });
    client.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const port = server.address().port;
      resolve({
        port,
        close: () => new Promise((r) => server.close(r)),
        server
      });
    });
  });
}

/* 中继注册表：同一个二级代理的所有账号共享一条中继（出口相同，无差别）。
   生命周期 = 进程生命周期（中继很轻量，空转无成本；进程重启自动清）。 */
const relays = new Map();

export async function ensureRelay(exitProxyUrl, upstreamProxyUrl) {
  const key = `${upstreamProxyUrl || ''}>>${exitProxyUrl}`;
  if (relays.has(key)) return relays.get(key);
  const relay = await createChainRelay({ exitProxy: exitProxyUrl, upstreamProxy: upstreamProxyUrl });
  const entry = { port: relay.port, close: relay.close, key };
  relays.set(key, entry);
  logger.info(`[chain-relay] 中继已起: 0.0.0.0:${relay.port} → ${upstreamProxyUrl ? '一级→' : ''}二级代理`);
  return entry;
}

/** 本机去往某个 LAN 对端时使用的源 IP（= 对端回连我们应填的地址）。
 *  用 UDP connect 不发包探测路由表即可拿到正确网卡。 */
export function lanIpTowards(peerHost) {
  // UDP connect 不发任何包，只让内核做路由选择——瞬间拿到正确网卡的源 IP。
  // （TCP 版本在这里是错的：对端 80 端口没人听，连接永远建立不起来）
  return new Promise((resolve) => {
    import('node:dgram').then(({ default: dgram }) => {
      const sock = dgram.createSocket('udp4');
      const done = (ip) => {
        try { sock.close(); } catch { /* ignore */ }
        resolve(ip || '');
      };
      try {
        sock.connect(80, peerHost, (err) => {
          if (err) return done('');
          done(sock.address()?.address || '');
        });
      } catch {
        done('');
      }
      setTimeout(() => done(''), 2000);
    });
  });
}
