/**
 * SMSBower 目录缓存：国家列表 / 服务列表。
 *
 * 为什么要有这一层：
 *   1. 平台的国家是数字 ID（不是 +86），必须来自平台，不能靠猜——
 *      猜错会直接买到错误国家的号码，是真实资金损失；
 *   2. getCountries 不属于公开文档里列的六个动作，只能「先试再回退」：
 *      优先 getCountries（带名字），失败回退 getPrices（只有 ID + 价格）；
 *   3. 拉一次就落盘，24 小时有效，面板打开即可用，不重复消耗请求。
 *
 * 缓存文件：data/sms-countries.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { config, abs } from '../config.js';
import { logger } from '../util/log.js';
import { SmsBower } from './smsbower.js';

const CACHE_FILE = () => abs('data/sms-countries.json');
const DEFAULT_TTL = 24 * 3600 * 1000;

/**
 * 内置种子表：202 个国家，直接取自官方文档
 * https://smsbower.app/cn/api?page=client 的「国家列表」。
 * 作用：没配 api_key、或平台暂时拉不到时，下拉框依然可用（离线可用）。
 * 校验点：0=俄罗斯、3=中国、14=香港、55=台湾、187=美国。
 */
let seedCache = null;
export function seedCountries() {
  if (seedCache) return seedCache;
  try {
    const file = new URL('./sms-countries-seed.json', import.meta.url);
    seedCache = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    seedCache = [];
  }
  return seedCache;
}

/** "0:Russia\n1:Ukraine" → [{id:0,name:'Russia'}] */
export function parseCountryText(text = '') {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s*[:\-|]\s*(.+)$/);
    if (m) out.push({ id: Number(m[1]), name: m[2].trim() });
  }
  return out;
}

/** 兼容 JSON 的几种形态：[{id,name}] / {"0":"Russia"} / {0:{name}} */
export function parseCountryJson(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const it of raw) {
      const id = Number(it?.id ?? it?.country ?? it?.code ?? NaN);
      const name = it?.name ?? it?.title ?? it?.country_name ?? '';
      if (Number.isFinite(id) && name) out.push({ id, name: String(name) });
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const id = Number(k);
      if (!Number.isFinite(id)) continue;
      if (typeof v === 'string') out.push({ id, name: v });
      else if (v && typeof v === 'object') {
        /* smsbower 的 getCountries 用 {id,rus,eng,chn} 三语字段，不是 name/title/country_name。
           老实现只认后三者，于是 203 个国家全变成「国家 #16」这种占位名（2026-12-03 实测）。
           优先中文名，其次英文，最后俄文。 */
        const name = v.chn || v.eng || v.name || v.title || v.country_name || v.rus || '';
        if (name) out.push({ id, name: String(name) });
        else out.push({ id, name: `国家 #${id}`, price: pickPrice(v) });
      }
    }
  }
  return out;
}

/** 从 getPrices 的 {服务:{cost,count}} 里挑一个代表价（优先我们自己的服务） */
function pickPrice(node, prefer = 'go') {
  if (!node || typeof node !== 'object') return null;
  const direct = node[prefer];
  if (direct && typeof direct === 'object') {
    return { service: prefer, cost: Number(direct.cost ?? 0), count: Number(direct.count ?? 0) };
  }
  let best = null;
  for (const [svc, v] of Object.entries(node)) {
    if (!v || typeof v !== 'object') continue;
    const cost = Number(v.cost ?? 0);
    if (!best || (cost > 0 && cost < best.cost)) best = { service: svc, cost, count: Number(v.count ?? 0) };
  }
  return best;
}

/** getPrices 的无参返回 → 国家列表（只有 ID + 价格，没有名字） */
export function parsePricesJson(raw, prefer = 'go') {
  const out = [];
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const id = Number(k);
    if (!Number.isFinite(id)) continue;
    const p = pickPrice(v, prefer);
    out.push({
      id,
      name: `国家 #${id}`,
      price: p ? p.cost : null,
      count: p ? p.count : null,
      service: p ? p.service : null
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

export function readCache(file = CACHE_FILE()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(j.items)) return null;
    return j;
  } catch {
    return null;
  }
}

export function writeCache(payload, file = CACHE_FILE()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    return true;
  } catch (e) {
    logger.warn(`国家列表缓存写入失败: ${e.message}`);
    return false;
  }
}

/**
 * 取国家列表（带缓存）。
 * @param {{client?: SmsBower, force?: boolean, ttlMs?: number, log?: Function}} opts
 * @returns {Promise<{items:Array, fetchedAt:number, source:string, fromCache:boolean, ttlMs:number, error?:string}>}
 */
export async function loadCountries({ client, force = false, ttlMs = DEFAULT_TTL, log = () => {}, file } = {}) {
  const cacheFile = file || CACHE_FILE();
  const cached = readCache(cacheFile);
  const fresh = cached && Date.now() - Number(cached.fetchedAt || 0) < ttlMs;
  if (!force && fresh) {
    return { ...cached, fromCache: true, ttlMs };
  }

  const cli = client || new SmsBower();
  if (!cli.ready) {
    if (cached) return { ...cached, fromCache: true, ttlMs, error: '未配置 api_key，返回旧缓存' };
    return { items: seedCountries(), fetchedAt: 0, source: 'seed', fromCache: false, ttlMs, error: '未配置 api_key，当前为内置国家表' };
  }

  // 1) getCountries（不在公开文档里，先试）
  try {
    const text = await cli.call('getCountries');
    let items = [];
    if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try {
        items = parseCountryJson(JSON.parse(text));
      } catch {
        items = [];
      }
    }
    if (!items.length) items = parseCountryText(text);
    if (items.length) {
      /* 补价格：getCountries 只给名字，价格得另取。
         面板「换号设置」靠这个价格档决定选哪个国家（$0.06 低质档 vs $0.6 优质档），
         合并失败不影响国家列表可用，只是没有单价。 */
      try {
        /* 注意不能走 cli.prices()：它的 country 默认取 this.country，只会返回当前那一国。
           这里要全量价格表（按 service 过滤），所以直接调 getPrices 且不带 country。 */
        const raw = JSON.parse(await cli.call('getPrices', { service: cli.service }));
        const priceMap = new Map(parsePricesJson(raw, cli.service).map((p) => [p.id, p]));
        items = items.map((it) => {
          const p = priceMap.get(it.id);
          return p ? { ...it, price: p.price, count: p.count, service: p.service } : it;
        });
      } catch (e) {
        log(`价格合并跳过: ${e.code || e.message}`);
      }
      const payload = { items, fetchedAt: Date.now(), source: 'getCountries' };
      writeCache(payload, cacheFile);
      log(`国家列表：getCountries 拿到 ${items.length} 条（含价格）`);
      return { ...payload, fromCache: false, ttlMs };
    }
  } catch (e) {
    log(`getCountries 不可用（${e.code || e.message}），回退 getPrices`);
  }

  // 2) getPrices 无参 → 所有国家
  try {
    const raw = await cli.prices();
    const items = parsePricesJson(raw, cli.service);
    if (items.length) {
      const payload = { items, fetchedAt: Date.now(), source: 'getPrices' };
      writeCache(payload, cacheFile);
      log(`国家列表：getPrices 拿到 ${items.length} 条（无国家名）`);
      return { ...payload, fromCache: false, ttlMs };
    }
  } catch (e) {
    log(`getPrices 失败: ${e.code || e.message}`);
    if (cached) return { ...cached, fromCache: true, ttlMs, error: `刷新失败（${e.code || e.message}），返回旧缓存` };
    const seed = seedCountries();
    return { items: seed, fetchedAt: 0, source: 'seed', fromCache: false, ttlMs, error: e.code || e.message };
  }

  if (cached) return { ...cached, fromCache: true, ttlMs, error: '平台未返回国家数据，返回旧缓存' };
  return { items: seedCountries(), fetchedAt: 0, source: 'seed', fromCache: false, ttlMs, error: '平台未返回国家数据，当前为内置国家表' };
}

/** 服务列表（同样缓存，保存在同一个文件的 services 字段） */
export async function loadServices({ client, force = false, ttlMs = DEFAULT_TTL, file } = {}) {
  const cacheFile = file || CACHE_FILE();
  const cached = readCache(cacheFile);
  if (!force && cached?.services?.items?.length && Date.now() - Number(cached.services.fetchedAt || 0) < ttlMs) {
    return { ...cached.services, fromCache: true };
  }
  const cli = client || new SmsBower();
  if (!cli.ready) {
    return cached?.services || { items: [{ code: 'go', name: 'Google' }], fetchedAt: 0, fromCache: false, error: '未配置 api_key' };
  }
  try {
    const list = await cli.services();
    const payload = { items: list.map((s) => ({ code: s.code, name: s.name })), fetchedAt: Date.now() };
    const base = readCache(cacheFile) || { items: [] };
    writeCache({ ...base, services: payload }, cacheFile);
    return { ...payload, fromCache: false };
  } catch (e) {
    return cached?.services || { items: [{ code: 'go', name: 'Google' }], fetchedAt: 0, fromCache: false, error: e.code || e.message };
  }
}

export default { loadCountries, loadServices, readCache, writeCache, parseCountryText, parseCountryJson, parsePricesJson };
