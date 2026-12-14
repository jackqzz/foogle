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

export function serveWebConsole(req, res, pathname, dist) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname === '/app') {
    res.writeHead(308, { location: '/app/' }).end();
    return true;
  }
  if (!pathname.startsWith('/app/')) return false;

  const relative = decodeURIComponent(pathname.slice('/app/'.length));
  const requested = path.resolve(dist, relative);
  if (requested !== dist && !requested.startsWith(dist + path.sep)) return false;

  let file = requested;
  let stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    if (relative === 'assets' || relative.startsWith('assets/') || path.extname(relative)) return false;
    file = path.join(dist, 'index.html');
    stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      if (relative) return false;
      res.writeHead(307, { location: '/', 'cache-control': 'no-store' }).end();
      return true;
    }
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
