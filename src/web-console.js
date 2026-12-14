import fs from 'node:fs';
import path from 'node:path';

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

export function isWebConsolePage(pathname) {
  return /^\/(?:(?:overview|tasks|accounts\/(?:masters|children|external|deleted)|pools|proxies|automation|users|channels|settings)\/?)?$/.test(pathname);
}

export function webConsoleRedirect({ pathname, search }) {
  if (pathname === '/app') return '/' + search;
  if (!pathname.startsWith('/app/')) return '';
  const page = pathname.slice('/app'.length);
  return isWebConsolePage(page) ? page + search : '';
}

export function serveWebConsole(req, res, url, dist) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const redirect = webConsoleRedirect(url);
  if (redirect) {
    res.writeHead(308, { location: redirect, 'cache-control': 'no-store' }).end();
    return true;
  }

  const page = isWebConsolePage(url.pathname);
  let file;
  if (page) {
    file = path.join(dist, 'index.html');
  } else if (url.pathname.startsWith('/assets/')) {
    const assetDir = path.join(dist, 'assets');
    try {
      file = path.resolve(dist, '.' + decodeURIComponent(url.pathname));
    } catch {
      return false;
    }
    if (!file.startsWith(assetDir + path.sep)) return false;
  } else {
    return false;
  }

  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    if (!page) return false;
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'Foogle 管理后台尚未构建。请在项目根目录运行 npm --prefix web run build 后刷新。');
    return true;
  }

  res.writeHead(200, {
    'content-type': contentTypes[path.extname(file)] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-store'
  });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}
