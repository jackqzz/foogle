/**
 * src/cdp —— CDP 直连兼容层（替换旧驱动层的传输/会话那两层）。
 *
 * 用法（与旧驱动层同形状，业务代码不用改）：
 *   const { CdpBrowser } = await import('./cdp/index.js');
 *   const context = await CdpBrowser.connect(wsEndpoint, { timeoutMs: 45000 });
 *   context.setDefaultTimeout(45000);
 *   await context.addInitScript({ content: initSource });
 *   const page = context.pages()[0] || (await context.newPage());
 *   await page.goto('https://accounts.google.com/...', { waitUntil: 'domcontentloaded' });
 *   const loc = page.locator('button:has-text("不用了")').first();
 *   if (await loc.isVisible()) await loc.click();
 *
 * 与旧驱动层的差别只在「下面怎么发命令」：
 *   - 永不发 Runtime 域的 enable / addBinding 命令（这是本层存在的全部理由）
 *   - Runtime 只用于单条 evaluate；Network 只在订阅请求事件时开；Fetch 只在 route() 时开
 *   - Page 域常开（同步 url() 依赖 Page.frameNavigated 维护缓存）
 */

import { CdpConnection } from './connection.js';
import { CdpContext } from './context.js';
import { CdpPage, CdpLocator } from './page.js';

export class CdpBrowser {
  /**
   * 连上一个已经起了 --remote-debugging-port 的真实浏览器。
   * @param {string} endpoint ws://127.0.0.1:PORT/devtools/browser/<uuid>
   * @param {{timeoutMs?:number, info?:object}} [opts]
   * @returns {Promise<CdpContext>} 直接返回 context：调用方拿到的就是「context」
   */
  static async connect(endpoint, opts = {}) {
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 45000;
    const conn = await CdpConnection.connect(endpoint, { timeoutMs });
    const context = new CdpContext(conn, { timeoutMs });
    try {
      await context._init();
    } catch (e) {
      conn.close();
      throw new Error(`CdpBrowser.connect: 初始化失败 ${e.message}`);
    }
    return context;
  }
}

export { CdpConnection, CdpContext, CdpPage, CdpLocator };
export default CdpBrowser;
