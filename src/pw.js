import { createRequire } from 'node:module';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);

let cached = null;

/**
 * playwright-core 优先，其次本机全局安装的 playwright。
 * 刻意不引入 playwright（含浏览器下载），浏览器用系统 Chrome 或已装 chromium。
 */
export async function loadPlaywright() {
  if (cached) return cached;

  const tries = ['playwright-core', 'playwright'];
  for (const name of tries) {
    try {
      const mod = require(name);
      if (mod && mod.chromium) {
        cached = mod;
        return cached;
      }
    } catch {
      /* 下一个 */
    }
  }

  try {
    const globalRoot = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
      encoding: 'utf8',
      timeout: 20000
    }).trim();
    for (const name of tries) {
      try {
        const mod = require(path.join(globalRoot, name));
        if (mod && mod.chromium) {
          cached = mod;
          return cached;
        }
      } catch {
        /* 下一个 */
      }
    }
  } catch {
    /* 没有 npm 也不致命，下面统一报错 */
  }

  throw new Error('未找到 playwright-core，请先在项目目录执行: npm i');
}
