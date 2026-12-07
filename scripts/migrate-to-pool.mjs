/**
 * 一次性迁移（2026-12-07 母号容器废除，用户裁决）：
 *   ① 全部子号/独立号入池（容量 10/窗，超容自动新开 Roxy 窗+独占代理）
 *   ② 清除所有母号的 childrenProfileId（母号不再关联任何子号容器）
 *
 * 必须在服务停止时跑（与 server 共享 db.json，并发 persist 会互相覆盖）。
 * Roxy 侧的 xxx [children] 窗口本体不删（配置不花钱，用户可在 Roxy 客户端批量清理）。
 */
import { listAccounts, patchAccount } from '../src/store.js';
import { assignChildToPool, createPoolContainer } from '../src/pool.js';
import { logger } from '../src/util/log.js';

const accounts = listAccounts();
const targets = accounts.filter((a) => a.role !== 'master' && !a.poolContainerId);
console.log(`待入池: ${targets.length} 个（子号/独立号）`);

let ok = 0, fail = 0;
for (const acc of targets) {
  try {
    let r = await assignChildToPool(acc.id);
    if (!r.ok && /容量已满/.test(r.detail || '')) r = await assignChildToPool(acc.id);
    if (r.ok) {
      ok++;
      console.log(`✓ ${acc.email} → ${r.poolName}`);
    } else {
      fail++;
      console.log(`✗ ${acc.email}: ${r.detail}`);
    }
  } catch (e) {
    fail++;
    console.log(`✗ ${acc.email}: ${String(e?.message || e).slice(0, 100)}`);
  }
}

// 母号 childrenProfileId 清除
const masters = listAccounts().filter((a) => a.role === 'master' && a.childrenProfileId);
for (const m of masters) {
  await patchAccount(m.id, { childrenProfileId: '' });
  console.log(`母号容器关联已解除: ${m.email}`);
}

console.log(`\n迁移完成: 入池 ${ok}/${targets.length}，失败 ${fail}，母号容器解除 ${masters.length} 个`);
process.exit(fail ? 1 : 0);
