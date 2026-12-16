import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';
import { webConsoleRedirect } from '../src/web-console.js';

const backendPaths = ['/api', '/login', '/qr'];

function adminAccess(target: string): Plugin {
  return {
    name: 'foogle-admin-access',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const { pathname } = url;
        if (backendPaths.some(path => pathname.startsWith(path))) return next();

        try {
          const check = await fetch(new URL('/api/auth/me', target), {
            headers: req.headers.cookie ? { cookie: req.headers.cookie } : undefined,
            signal: AbortSignal.timeout(3000)
          });
          if (!check.ok) throw new Error('无法读取登录会话');
          const { user, caps } = await check.json();
          if (caps?.console) {
            const location = webConsoleRedirect(url);
            if (!location) return next();
            res.writeHead(308, { location, 'cache-control': 'no-store' }).end();
            return;
          }
          if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
            const location = user ? '/qrs' : '/login?next=' + encodeURIComponent(pathname + url.search);
            res.writeHead(302, { location, 'cache-control': 'no-store' }).end();
            return;
          }
          res.writeHead(user ? 403 : 401, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
          res.end('请使用后台凭据登录。');
        } catch {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('无法连接 Foogle 后端。');
        }
      });
    }
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'FOOGLE_');
  const target = env.FOOGLE_API_ORIGIN || 'http://127.0.0.1:8787';
  return {
    base: '/',
    plugins: [react(), tailwindcss(), adminAccess(target)],
    server: {
      host: '127.0.0.1',
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL('../src/util/gmail.js', import.meta.url)),
        fileURLToPath(new URL('../public/qr-check.js', import.meta.url))] },
      proxy: Object.fromEntries(backendPaths.map(path => [path, target]))
    }
  };
});
