import assert from 'node:assert/strict';
import { POOL_CAPACITY } from '../../../src/pool.js';
import {
  bindProxyToAccount, bindProxyToPool, importProxies, listProxies, patchAccount, setProxyInfo, upsertPoolContainer
} from '../../../src/store.js';

const proxyRows = [
  ['US', 92], ['JP', 115], ['DE', '连接超时'], ['SG', null],
  ['US', 43], ['US', 71], ['CA', 103], ['AU', '握手失败'],
  ['GB', 177], ['FR', null], ['KR', 62], ['HK', '代理暂不可用'],
  ['US', 83], ['DE', null], ['GB', '请求超时'], ['SG', 52], ['CA', null], ['JP', null]
];

function proxyInfo(country, response, index, now) {
  if (response == null) return { status: 'unchecked', info: null };
  const checkedAt = now - (index + 2) * 60_000;
  return typeof response === 'number'
    ? { status: 'ok', info: { ok: true, exitIp: `192.0.2.${42 + index}`, country, checkedAt, ms: response } }
    : { status: 'fail', info: { ok: false, error: response, checkedAt, ms: 500 } };
}

export async function seedDemoResources(now, { masters, children, standalone }) {
  const proxyUrls = proxyRows.map((_, index) => {
    const scheme = index % 3 === 1 ? 'socks5' : 'http';
    const auth = index % 4 === 0 ? `demo-${index + 1}:demo-placeholder@` : '';
    return `${scheme}://${auth}127.0.0.1:${32_001 + index}`;
  });
  assert.equal((await importProxies(proxyUrls.join('\n'))).added, proxyRows.length);
  const proxyByUrl = new Map(listProxies().items.map(proxy => [proxy.url, proxy]));
  const proxies = proxyRows.map(([country, response], index) => ({
    ...proxyByUrl.get(proxyUrls[index]), ...proxyInfo(country, response, index, now)
  }));

  const poolRows = [
    ['北美共享池', children.slice(0, 12), true],
    ['东亚共享池', children.slice(12, 22), true],
    ['欧洲候补池', [...children.slice(22, 28), standalone[0]], true],
    ['待配代理池', children.slice(28, 33), false],
    ['新加坡预备池', [], true],
    ['备用容器', [], false]
  ];
  const pools = [];
  for (const [index, [name, members, proxied]] of poolRows.entries()) {
    const id = `de100000000${index + 1}`;
    const bound = proxied ? await bindProxyToPool(id) : null;
    if (proxied) assert.ok(bound);
    const pool = {
      name, dirId: `demo-window-${index + 1}`, capacity: POOL_CAPACITY,
      createdAt: now - (poolRows.length - index) * 86_400_000, proxy: bound?.url || ''
    };
    await upsertPoolContainer(id, pool);
    for (const member of members) await patchAccount(member.id, { poolContainerId: id });
    pools.push({ id, ...pool });
  }

  const personalOwners = ['aurora', 'bay', 'cedar', 'echo', 'jade', 'meadow', 'ridge', 'yun'];
  const accounts = new Map([...masters, ...standalone].map(account => [account.key, account]));
  for (const [index, key] of personalOwners.entries()) {
    const account = accounts.get(key);
    const proxy = proxies[index + 4];
    assert.equal(await bindProxyToAccount(proxy.id, account.id), true);
    await patchAccount(account.id, { proxyInfo: proxy.info, proxyCountry: proxy.info?.country || '' });
  }
  for (const proxy of proxies) await setProxyInfo(proxy.id, { status: proxy.status, info: proxy.info });
  return pools;
}
