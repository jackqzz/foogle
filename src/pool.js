/**
 * 子号池容器集群（2026-12-07 池化改造，用户裁决）。
 *
 * 模型：池容器 = 不与母号绑定的独立浏览器窗口（Roxy profile），专门存子号会话。
 *   - 硬容量 10/容器：Google 单浏览器登录会话上限，超了必须新开窗口
 *   - 每个容器创建时从代理池独占分配一个出口（1:1 sticky，assignedTo=['pool:<id>']）——
 *     容器内子号共享出口不可避免，容器之间出口互不相同（用户裁决）
 *   - 子号分配给母号只是组织关系（家庭邀请/移除的对象），
 *     登录/解锁/接受邀请等一切浏览器动作永远在池容器执行（sessionKeyOf 池路由）
 *   - 导入时可选入池（默认）或母号容器旧模型
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import {
  listPoolContainers, getPoolContainer, upsertPoolContainer, poolOccupancy, poolAssignedCount,
  patchAccount, listAccounts, bindProxyToPool, unbindProxyFromPool
} from './store.js';
import { logger } from './util/log.js';

export const POOL_CAPACITY = 10;

/** 池容器伪账号——openProfile/fingerprintFor 只读这些字段，形状对齐账号即可复用全链 */
export function poolPseudoAccount(pool) {
  return {
    id: `pool:${pool.id}`,
    email: pool.name || pool.id,
    role: 'pool',
    proxy: pool.proxy || '',
    fpSeed: pool.fpSeed || pool.id,
    // Roxy 模式 openProfile 读 profileOwner.adsProfileId 作 dirId——预置后跳过创建分支
    adsProfileId: pool.dirId || '',
    poolContainer: true
  };
}

function nextPoolName(existing) {
  let n = existing.length + 1;
  const names = new Set(existing.map((p) => p.name));
  while (names.has(`pool-${n}`)) n++;
  return `pool-${n}`;
}

/** 从代理池挑一条空闲代理并原子绑给池容器（1:1 独占）。无空闲返回 null。 */
async function bindProxyForPool(poolId) {
  return bindProxyToPool(poolId);
}

/** 找有容量的池容器；没有就新建。返回 {ok, pool, created} */
export async function ensurePoolSlot() {
  const pools = listPoolContainers();
  for (const p of pools) {
    /* full=实证撞过 Google 会话上限——分配数≠真实会话数（幽灵会话/历史登录残留
       也占 multi-sign-in 槽位），标满的容器永久跳过分配，既有会话仍可用。 */
    if (p.full) continue;
    if (poolOccupancy(p.id) < (p.capacity || POOL_CAPACITY)) return { ok: true, pool: p, created: false };
  }
  return createPoolContainer();
}

/** 容器实证撞 Google 会话上限 → 标满。此后不再接纳新分配（既有子号会话不受影响）。 */
export async function markPoolFull(poolId, note = '') {
  const pool = await upsertPoolContainer(poolId, { full: true, fullAt: Date.now(), fullNote: note });
  logger.warn(`[pool] ${pool?.name || poolId} 标记已满（Google 会话上限）${note ? `：${note}` : ''}`);
  return pool;
}

/** 解除标满（会话自然衰减后想重新启用时手动用；full 旗标复位）。 */
export async function clearPoolFull(poolId) {
  const pool = await upsertPoolContainer(poolId, { full: false, fullAt: 0, fullNote: '' });
  logger.info(`[pool] ${pool?.name || poolId} 解除已满标记，恢复接纳分配`);
  return pool;
}

/** 新建池容器：Roxy 建窗 + 独占代理 + 注册。 */
export async function createPoolContainer() {
  const mode = String(config.browserMode || 'sidecar').toLowerCase();
  if (mode !== 'roxy' && mode !== 'ads') {
    return { ok: false, detail: `池容器需要远端指纹浏览器模式（当前=${mode}）` };
  }
  const existing = listPoolContainers();
  const poolId = crypto.randomBytes(6).toString('hex');
  const name = nextPoolName(existing);

  // 1) 独占代理（先于建窗——窗口要带着代理出生）
  const bound = await bindProxyForPool(poolId);
  const proxy = bound?.url || '';
  if (!proxy) {
    logger.warn(`[pool] ${name} 代理池无空闲代理，容器将直连出生——建议尽快补代理后重建/换绑`);
  }

  // 2) Roxy 建窗
  const { mod: fb, name: fbName } = await fbProviderLazy(mode);
  if (!fb.adsConfigured()) return { ok: false, detail: '指纹浏览器未配置（Roxy/AdsPower API）' };
  let dirId = '';
  try {
    const created = await fb.adsCreateProfile({
      name: `${name} [pool]`,
      proxy,
      remark: 'sidecar-pool-container'
    });
    dirId = created.profile_id;
  } catch (e) {
    // 建窗失败——代理绑定回滚，别占用
    if (bound) await unbindProxyFromPool(poolId).catch(() => {});
    return { ok: false, detail: `池容器建窗失败: ${String(e.message || e).slice(0, 100)}` };
  }

  // 3) 注册
  const pool = await upsertPoolContainer(poolId, {
    name, dirId, proxy, capacity: POOL_CAPACITY, createdAt: Date.now()
  });
  logger.info(`[pool] 池容器已创建: ${name} dirId=${dirId} 代理=${proxy ? '已独占分配' : '直连(缺代理)'}`);
  return { ok: true, pool, created: true };
}

async function fbProviderLazy(mode) {
  const { fbProvider } = await import('./browser.js');
  return fbProvider(mode);
}



/**
 * 把一个子号分进池（幂等）：已在池且有容量保持不动；否则找/开容器分配。
 * 返回 {ok, poolId, poolName, detail}
 */
export async function assignChildToPool(childId) {
  const acc = listAccounts().find((a) => a.id === childId);
  if (!acc) return { ok: false, detail: '账号不存在' };
  /* 池只存子号：母号有自己的个人窗+子号容器体系，入池会让 sessionKeyOf
     把它路由进池窗——母号窗与容器语义全崩。独立号是「未分组的子号候补」，
     放行（用户裁决：池子号可分配到母号，独立号先入池等着被分）。 */
  if (acc.role === 'master') return { ok: false, detail: '母号不能入池（池只存子号/独立号）' };
  if (acc.poolContainerId) {
    const cur = getPoolContainer(acc.poolContainerId);
    if (cur) return { ok: true, poolId: cur.id, poolName: cur.name, detail: `已在 ${cur.name}`, reused: true };
    // 池记录没了——清除悬空引用重新分配
    await patchAccount(acc.id, { poolContainerId: '' });
  }
  const slot = await ensurePoolSlot();
  if (!slot.ok) return { ok: false, detail: slot.detail || '池容器分配失败' };
  // 容量尾检（并发导入时 ensurePoolSlot 的读快照可能已旧）
  if (poolOccupancy(slot.pool.id) >= (slot.pool.capacity || POOL_CAPACITY)) {
    return { ok: false, detail: `${slot.pool.name} 容量已满（并发挤兑），请重试` };
  }
  await patchAccount(acc.id, { poolContainerId: slot.pool.id });
  return { ok: true, poolId: slot.pool.id, poolName: slot.pool.name, detail: `已入池 ${slot.pool.name}`, created: slot.created };
}

/** 批量入池：逐个分配（容量闸门在 assignChildToPool 内逐个生效，超容自动开新窗） */
export async function assignChildrenToPool(childIds = []) {
  const results = [];
  for (const id of childIds) {
    // 容量满时 ensurePoolSlot 会自动开新容器——重试一次覆盖并发挤兑
    let r = await assignChildToPool(id);
    if (!r.ok && /容量已满/.test(r.detail || '')) r = await assignChildToPool(id);
    results.push({ id, ...r });
  }
  return results;
}

/** 池视图（面板用）：容器+占用+成员 */
export function poolView() {
  const accounts = listAccounts();
  return listPoolContainers().map((p) => {
    const members = accounts.filter((a) => a.poolContainerId === p.id);
    /* 占用双数字（2026-12-07 用户裁决）：occupancy=可登录有效占用（容量闸门口径），
       assigned=名义总分配（含死号）——死号不占槽但仍是池成员 */
    const deadCount = members.filter((a) => a.screen?.state === 'dead' || a.status === 'dead').length;
    return {
      id: p.id,
      name: p.name,
      dirId: p.dirId,
      proxyMasked: p.proxy ? p.proxy.replace(/\/\/([^:]+):[^@]+@/, '//$1:***@') : '',
      capacity: p.capacity || POOL_CAPACITY,
      full: Boolean(p.full),
      occupancy: members.length - deadCount,
      assigned: members.length,
      deadCount,
      members: members.map((a) => ({ id: a.id, email: a.email, status: a.status, dead: a.screen?.state === 'dead' || a.status === 'dead' }))
    };
  });
}
