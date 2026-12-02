/**
 * 国家目录缓存自测：解析三种返回形态 + getCountries→getPrices 回退 + 缓存命中/过期。
 *   node scripts/sms-catalog-selftest.js
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCountryText,
  parseCountryJson,
  parsePricesJson,
  loadCountries,
  readCache
} from '../src/google/sms-catalog.js';

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

/** 假客户端：controlled 决定 getCountries 成功还是抛错 */
function fakeClient({ countries = null, prices = null, ready = true } = {}) {
  return {
    ready,
    service: 'go',
    calls: [],
    async call(action) {
      this.calls.push(action);
      if (action === 'getCountries') {
        if (countries === 'throw') throw Object.assign(new Error('BAD_ACTION'), { code: 'BAD_ACTION' });
        return countries;
      }
      throw Object.assign(new Error('BAD_ACTION'), { code: 'BAD_ACTION' });
    },
    async prices() {
      this.calls.push('getPrices');
      if (prices === 'throw') throw Object.assign(new Error('NO_PRICES'), { code: 'NO_PRICES' });
      return prices;
    }
  };
}

async function main() {
  console.log('\n[解析]');
  const t1 = parseCountryText('0:Russia\n1:Ukraine\n2:Kazakhstan');
  check('文本形态 "id:name"', t1.length === 3 && t1[0].id === 0 && t1[0].name === 'Russia', JSON.stringify(t1[0]));
  const t2 = parseCountryJson([{ id: 3, name: 'China' }, { country: 7, title: 'Malaysia' }]);
  check('JSON 数组形态', t2.length === 2 && t2[1].name === 'Malaysia', JSON.stringify(t2));
  const t3 = parseCountryJson({ 0: 'Russia', 5: { name: 'Myanmar' } });
  check('JSON 对象形态', t3.length === 2 && t3[1].name === 'Myanmar', JSON.stringify(t3));
  const t4 = parsePricesJson({ 0: { go: { cost: 0.35, count: 1200 } }, 4: { tg: { cost: 0.1, count: 5 } } });
  check('价格形态生成 id 列表', t4.length === 2 && t4[0].id === 0 && t4[0].price === 0.35, JSON.stringify(t4[0]));
  check('价格形态无 go 时挑最便宜', t4[1].service === 'tg', JSON.stringify(t4[1]));

  // 缓存文件隔离到临时目录
  const tmp = path.join(os.tmpdir(), `sms-cache-${Date.now()}.json`);
  const cwd = process.cwd();
  process.chdir(os.tmpdir());
  const cacheName = 'sms-cache-test-' + Date.now();
  fs.mkdirSync(path.join(process.cwd(), 'data'), { recursive: true });

  console.log('\n[回退链]');
  const c1 = fakeClient({ countries: '0:Russia\n1:Ukraine' });
  const r1 = await loadCountries({ client: c1, force: true, file: tmp });
  check('getCountries 成功即用', r1.items.length === 2 && r1.source === 'getCountries', r1.source);
  check('落盘缓存', readCache(tmp)?.items?.length === 2);
  const c2 = fakeClient({ countries: '0:Russia' });
  const r2 = await loadCountries({ client: c2, file: tmp });
  check('二次读取命中缓存', r2.fromCache === true && c2.calls.length === 0, `calls=${c2.calls.length}`);

  const c3 = fakeClient({ countries: 'throw', prices: { 0: { go: { cost: 0.5, count: 10 } } } });
  const r3 = await loadCountries({ client: c3, force: true, file: tmp });
  check('getCountries 失败回退 getPrices', r3.source === 'getPrices' && r3.items.length === 1, r3.source);
  check('回退后仍落盘', readCache(tmp)?.source === 'getPrices');

  console.log('\n[异常与降级]');
  const c4 = fakeClient({ ready: false });
  const r4 = await loadCountries({ client: c4, force: true, file: tmp });
  check('无 key 且有缓存 → 返回旧缓存并带提示', r4.fromCache === true && /api_key/.test(r4.error || ''), r4.error);

  const r4b = await loadCountries({ client: fakeClient({ ready: false }), force: true, file: path.join(os.tmpdir(), 'none-' + Date.now() + '.json') });
  check('无 key 且无缓存 → 内置国家表兜底', r4b.source === 'seed' && r4b.items.length > 100, `${r4b.source}/${r4b.items.length}`);
  check('种子表 id 对得上（0=俄罗斯 / 3=中国 / 187=美国）', (function(){ const g=id=>r4b.items.find(x=>x.id===id)?.name||''; return /俄罗斯/.test(g(0)) && g(3)==='中国' && g(187)==='美国'; })(), r4b.items.slice(0,4).map(x=>x.id+':'+x.name).join(','));

  const c5 = fakeClient({ countries: 'throw', prices: 'throw' });
  const r5 = await loadCountries({ client: c5, force: true, file: tmp });
  check('两种拉取都失败 → 旧缓存兜底', r5.fromCache === true && r5.items.length > 0, `${r5.items.length} 条 / ${r5.error}`);

  fs.rmSync(tmp, { force: true });
  const del = path.join(process.cwd(), 'data', 'sms-countries.json');
  fs.rmSync(del, { force: true });
  fs.rmSync(path.join(process.cwd(), 'data'), { recursive: true, force: true });
  process.chdir(cwd);

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${bad.length === 0 ? '全部通过' : `${bad.length} 项失败`}: ${results.length - bad.length}/${results.length}`);
  process.exit(bad.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('自测异常:', e);
  process.exit(1);
});
