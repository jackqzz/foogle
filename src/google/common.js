import fs from 'node:fs';
import path from 'node:path';
import { config, abs } from '../config.js';
import { ensureDir, stamp, sleep } from '../util/fsx.js';
import { logger } from '../util/log.js';

export { sleep };

/* ------------------------------------------------------------------ *
 * 通用页面动作：多选择器兜底 + 可见性判断，Google 的 DOM 经常换 id，
 * 所以每个动作都给一串候选，任何一个命中就继续。
 * ------------------------------------------------------------------ */

export async function isVisible(page, sel, timeout = 800) {
  try {
    const loc = page.locator(sel).first();
    await loc.waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

export async function firstVisible(page, sels, timeout = 1000) {
  for (const sel of sels) {
    if (await isVisible(page, sel, timeout)) return sel;
  }
  return null;
}

export async function clickFirst(page, sels, { timeout = 8000, label = '' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of sels) {
      try {
        const loc = page.locator(sel).first();
        const n = await loc.count();
        if (!n) continue;
        if (!(await loc.isVisible().catch(() => false))) continue;
        /* Google 验证页（iap/selfie 等）playwright 的 actionability 检查会卡死超时
           （遮罩/波纹层/不稳定重渲染）——locator.click 失败一律退化坐标裸点，
           裸鼠标事件序列是现场实证唯一可靠点击方式。 */
        try {
          await loc.click({ timeout: Math.min(2500, timeout), delay: 20 });
        } catch {
          const box = await loc.boundingBox().catch(() => null);
          if (!box) continue;
          const cx = box.x + box.width / 2;
          const cy = box.y + box.height / 2;
          await page.mouse.move(cx, cy, { steps: 3 }).catch(() => {});
          await sleep(100);
          await page.mouse.down().catch(() => {});
          await sleep(60);
          await page.mouse.up().catch(() => {});
        }
        if (label) logger.dim(`  点击 ${label} <- ${sel}`);
        return sel;
      } catch {
        /* 换下一个候选 */
      }
    }
    await sleep(350);
  }
  if (label) logger.warn(`  点击失败: ${label}`);
  return null;
}

export async function fillFirst(page, sels, value, { timeout = 10000, label = '' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of sels) {
      try {
        const loc = page.locator(sel).first();
        const n = await loc.count();
        if (!n) continue;
        if (!(await loc.isVisible().catch(() => false))) continue;
        await loc.click({ timeout: 4000 }).catch(() => {});
        await loc.fill('');
        // 逐字符输入更接近真实输入事件，可触发前端校验
        await loc.type(String(value), { delay: 35 });
        if (label) logger.dim(`  填入 ${label} <- ${sel}`);
        return sel;
      } catch {
        /* 换下一个候选 */
      }
    }
    await sleep(300);
  }
  if (label) logger.warn(`  填值失败: ${label}`);
  return null;
}

export async function waitAny(page, sels, { timeout = 20000, poll = 400 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of sels) {
      if (await isVisible(page, sel, 300)) return sel;
    }
    await sleep(poll);
  }
  return null;
}

export async function pageText(page, limit = 4000) {
  try {
    return (await page.evaluate(() => document.body?.innerText || '')).slice(0, limit);
  } catch {
    return '';
  }
}

export async function hasText(page, needles, limit = 8000) {
  const txt = await pageText(page, limit);
  const low = txt.toLowerCase();
  for (const n of needles) {
    if (low.includes(String(n).toLowerCase())) return n;
  }
  return null;
}

export async function goto(page, url, { timeout = 45000, tries = 2 } = {}) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      await sleep(600);
      return true;
    } catch (e) {
      lastErr = e;
      logger.warn(`  导航失败(${i + 1}/${tries}) ${url}: ${e.message}`);
      await sleep(1200);
    }
  }
  throw lastErr || new Error(`导航失败: ${url}`);
}

/** 关闭 Google 的各种弹窗：保存密码、开启同步、体验新版、cookie 提示 */
export async function dismissPrompts(page, rounds = 2) {
  const sels = [
    'button:has-text("不用了")',
    'button:has-text("以后再说")',
    'button:has-text("稍后")',
    'button:has-text("Not now")',
    'button:has-text("No thanks")',
    'button:has-text("Later")',
    'button:has-text("以后")',
    'button:has-text("拒绝")',
    'button:has-text("全部拒绝")',
    'button:has-text("Reject all")',
    'button[aria-label="关闭"]',
    'button[aria-label="Close"]',
    'div[role="dialog"] button[aria-label="关闭"]',
    '#dismiss',
    'button[jsname="LgbsSe"]:has-text("不用了")'
  ];
  for (let i = 0; i < rounds; i++) {
    const hit = await clickFirst(page, sels, { timeout: 1800, label: '关闭提示' });
    if (!hit) break;
    await sleep(500);
  }
}

export function artifactPath(account, tag) {
  const dir = ensureDir(abs(path.join(config.artifactsDir, String(account.email || account.id).replace(/[^\w.@-]/g, '_'))));
  return path.join(dir, `${stamp()}-${tag}.png`);
}

export async function shot(page, account, tag) {
  try {
    const file = artifactPath(account, tag);
    await page.screenshot({ path: file, fullPage: false });
    logger.dim(`  截图: ${path.relative(process.cwd(), file)}`);
    return file;
  } catch (e) {
    logger.dim(`  截图失败: ${e.message}`);
    return null;
  }
}

/** 选择器全部落空时，把页面结构 dump 下来方便补选择器 */
export async function dumpDom(page, account, tag = 'dom') {
  try {
    const txt = await page.evaluate(() => {
      const out = [];
      const nodes = document.querySelectorAll('input,button,a,form,[role="button"],[role="dialog"]');
      let i = 0;
      for (const el of nodes) {
        if (i++ > 120) break;
        const attrs = ['type', 'name', 'id', 'aria-label', 'jsname', 'placeholder'].map((a) => {
          const v = el.getAttribute(a);
          return v ? `${a}="${v}"` : '';
        }).filter(Boolean).join(' ');
        const txt2 = (el.innerText || el.value || '').trim().slice(0, 60).replace(/\s+/g, ' ');
        out.push(`${el.tagName.toLowerCase()} ${attrs} | ${txt2}`);
      }
      return out.join('\n');
    });
    const dir = ensureDir(abs(path.join(config.artifactsDir, String(account.email || account.id).replace(/[^\w.@-]/g, '_'))));
    const file = path.join(dir, `${stamp()}-${tag}.txt`);
    fs.writeFileSync(file, `URL: ${page.url()}\n\n${txt}`, 'utf8');
    logger.dim(`  DOM 快照: ${file}`);
    return file;
  } catch (e) {
    logger.dim(`  DOM 快照失败: ${e.message}`);
    return null;
  }
}

export function readStateFile(account) {
  const file = abs(path.join(config.statesDir, `${String(account.email || account.id).replace(/[^\w.@-]/g, '_')}.storageState.json`));
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
