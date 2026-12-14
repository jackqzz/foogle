import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';

function adminAccess(target: string): Plugin {
  return {
    name: 'foogle-admin-access',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const { pathname } = url;
        if (pathname !== '/app' && !pathname.startsWith('/app/')) return next();

        try {
          const check = await fetch(new URL('/', target), {
            method: 'HEAD',
            headers: req.headers.cookie ? { cookie: req.headers.cookie } : undefined,
            signal: AbortSignal.timeout(3000)
          });
          if (check.ok) return next();
          if ((check.status === 401 || check.status === 403) && req.method === 'GET' && req.headers.accept?.includes('text/html')) {
            const location = check.status === 403 ? '/qrs' : '/login?next=' + encodeURIComponent(pathname + url.search);
            res.writeHead(302, { location, 'cache-control': 'no-store' }).end();
            return;
          }
          res.writeHead(check.status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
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
    base: '/app/',
    plugins: [react(), tailwindcss(), adminAccess(target)],
    server: {
      host: '127.0.0.1',
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL('../src/util/gmail.js', import.meta.url))] },
      proxy: {
        '/api': target,
        '/login': target,
        '/qr': target,
        '^/(?:app\\.js|style\\.css|container-workbench\\.js)?$': target
      }
    }
  };
});
