import { copyFile, mkdir } from 'node:fs/promises';
import { bindAccountToChannelUser, getAccount, patchAccount, qrSessionOpen, qrSessionResolve, qrSessionVerifying } from '../../../src/store.js';

// The image decodes to a reserved example.test URL.
const image = new URL('./demo-qr.png', import.meta.url);
const exampleLink = 'https://example.test/foogle-qr-demo';

export async function seedReadyQr(id, checkedAt, refresh = 0) {
  const account = getAccount(id);
  await mkdir('data/qr', { recursive: true });
  await copyFile(image, `data/qr/${id}.png`);
  await patchAccount(id, { agy: { ...account.agy, shell: {
    state: 'manual_qr', checkedAt, refresh, qrUrl: exampleLink, detail: '样例二维码等待认领'
  } } });
}

export async function seedDemoQr(now, { children }, { admin, channel, east }) {
  const child = key => children.find(account => account.key === key);
  for (const [operator, keys] of [[channel, ['alex', 'faye', 'mika']], [east, ['della', 'vera']]]) {
    for (const key of keys) await bindAccountToChannelUser(child(key).id, operator.id);
  }
  await seedReadyQr(child('faye').id, now - 90_000);
  await seedReadyQr(child('vera').id, now - 60_000, 1);
  const checking = getAccount(child('xiu').id);
  await patchAccount(checking.id, { agy: { ...checking.agy, shell: {
    state: 'manual_confirmed', checkedAt: now - 30_000, refresh: 1, detail: '样例扫码结果等待系统复核'
  } } });
  for (const key of ['briar', 'chao', 'uma', 'beau']) {
    const account = getAccount(child(key).id);
    await patchAccount(account.id, { agy: {
      ...account.agy, refreshToken: 'demo-placeholder-refresh-token',
      unlock: { state: 'eligible' },
      ...(key === 'beau' ? { requestProbe: { ok: false, error: '样例验证已过期，等待重新处理' } } : {})
    } });
  }
  const history = [
    [channel, 'alex', 'confirmed'], [admin, 'della', 'confirmed'],
    [channel, 'mika', 'unverified'], [admin, 'tao', 'failed']
  ];
  for (const [operator, key, result] of history) {
    const account = child(key);
    const session = await qrSessionOpen(account, { owner: operator.id });
    await qrSessionVerifying(account.id, 'manual_checking');
    await qrSessionResolve(account.id, { sessionId: session.id, result, detail: '样例扫码记录' });
  }
}
