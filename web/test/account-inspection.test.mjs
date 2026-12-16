import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';

let vite;
let AccountDrawer;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null }
  });
  ({ AccountDrawer } = await vite.ssrLoadModule('/src/accounts/AccountDrawer.tsx'));
});

after(async () => { await vite?.close(); });

const master = { id: 'm1', role: 'master', email: 'manager@example.test' };
const child = { id: 'c1', role: 'child', email: 'morganlee@gmail.com', parentId: master.id };
const checkedAt = Date.UTC(2026, 11, 14, 9, 30);

function renderDrawer(account, others = []) {
  const client = new QueryClient();
  client.setQueryData(['account', account.id], { account });
  const accounts = [account, ...others];
  const index = { accounts, byId: new Map(accounts.map(row => [row.id, row])), masters: [] };
  const drawer = createElement(AccountDrawer, {
    id: account.id, index, operations: { pending: new Set() }, hideDead: true
  });
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, drawer)));
}

test('family member rows use each recorded reference and omit obsolete names', () => {
  const html = renderDrawer({
    ...master,
    inspect: { family: {
      state: 'manager', domVerified: true, memberCount: 2, checkedAt,
      members: ['Member', 'Member', 'Removed person'],
      memberRefs: [
        { href: '/family/member/g/1', name: 'Morgan Lee', email: 'Morgan.Lee@gmail.com' },
        { href: '/family/member/g/2', name: 'Robin Lee', email: 'robin@example.test' }
      ]
    } }
  }, [child]);

  assert.match(html, />Morgan Lee<.*>Morgan\.Lee@gmail\.com<.*>已纳管</u);
  assert.match(html, />Robin Lee<.*>robin@example\.test<.*>补充</u);
  assert.doesNotMatch(html, /Removed person|>Member</u);
  assert.match(html, />成员已复核</u);
  assert.match(html, />同步成员<\/button>/u);
});

test('family member names are readable for records that predate member references', () => {
  const html = renderDrawer({ ...master, inspect: { family: { state: 'manager', members: ['Older member'] } } });
  assert.match(html, />Older member</u);
});

test('an empty verified roster takes precedence over legacy member names', () => {
  const html = renderDrawer({ ...master, inspect: { family: {
    state: 'manager', domVerified: true, memberRefs: [], members: ['Removed member']
  } } });
  assert.doesNotMatch(html, />Removed member</u);
});

test('a pending invite offers acceptance for the matching child account', () => {
  const html = renderDrawer({
    ...master,
    inspect: { family: {
      state: 'manager', domVerified: true, memberRefs: [], checkedAt,
      invitations: [
        { id: '10', name: 'Morgan', email: ' Morgan.Lee+family@googlemail.com ' },
        { id: '11', name: 'Casey', email: 'casey.chen@example.test' },
        { id: '12', name: 'Taylor', email: 'taylor@example.test' }
      ]
    } }
  }, [child, { id: 'c2', email: 'caseychen@example.test', role: 'child' }, { id: 'm2', email: 'taylor@example.test', role: 'master' }]);

  const invitations = html.match(/<ul aria-label="待处理邀请"[^>]*>(.*?)<\/ul>/u)?.[1] ?? '';
  assert.match(invitations, />Morgan<.*>Morgan\.Lee\+family@googlemail\.com<.*>接受邀请<\/button>/u);
  assert.match(invitations, />Casey<.*>casey\.chen@example\.test<.*>未纳管</u);
  assert.match(invitations, />Taylor<.*>taylor@example\.test<.*>未纳管</u);
  assert.equal((invitations.match(/>接受邀请<\/button>/gu) ?? []).length, 1);
});

test('an invitation cannot be accepted from a mother other than the stored parent', () => {
  const html = renderDrawer({ ...master, inspect: { family: {
    state: 'manager', invitations: [{ email: child.email }]
  } } }, [{ ...child, parentId: 'another-parent' }]);
  assert.match(html, />归属其他母号</u);
  assert.doesNotMatch(html, />接受邀请<\/button>/u);
});

test('the account drawer shows the latest request result and quota at their actual values', () => {
  const html = renderDrawer({
    ...child,
    agy: {
      state: 'unknown', refreshToken: true, checkedAt,
      unlock: { state: 'eligible', checkedAt },
      requestProbe: { ok: false, status: 403, ms: 1320, error: 'Verification required', checkedAt },
      quota: {
        ok: true, checkedAt,
        groups: [{ name: 'Gemini', buckets: [
          { id: 'five-hour', window: '5h', remainingPct: 62.5, resetInMs: 7_200_000 },
          { id: 'week', window: 'WEEK', remainingPct: 0 },
          { id: 'unknown', window: 'unknown-window', remainingPct: null }
        ] }],
        models: [{ modelId: 'example-model', remainingPct: 39, resetTime: '2026-12-15T09:30:00Z' }]
      }
    }
  });

  assert.match(html, />解锁 GCP<\/button>/u);
  assert.match(html, />额度<\/button>/u);
  assert.match(html, /最近复核.*请求失败.*HTTP 403.*1\.3 秒.*Verification required/u);
  assert.match(html, /Gemini · 5h.*62\.5%.*重置/u);
  assert.match(html, /Gemini · 周.*0%/u);
  assert.match(html, /example-model.*39%/u);
  assert.doesNotMatch(html, /unknown-window/u);
});

test('a successful request supersedes a stale Cloud Shell warning', () => {
  const html = renderDrawer({
    ...child,
    agy: {
      state: 'clean', refreshToken: true,
      unlock: { state: 'unlocked', checkedAt },
      shell: { state: 'verify', detail: 'Stale verification warning' },
      requestProbe: { ok: true, status: 200, checkedAt }
    }
  });

  assert.match(html, />已解锁</u);
  assert.doesNotMatch(html, /云待验证|Stale verification warning/u);
  assert.match(html, /<button[^>]*disabled=""[^>]*>解锁 GCP<\/button>/u);
});

test('only non-master accounts point to the shared QR queue, self-check stays available', () => {
  assert.doesNotMatch(renderDrawer(master), /href="\/qrs"/);
  const html = renderDrawer(child);
  assert.match(html, /href="\/qrs"/);
  assert.match(html, /<button(?![^>]*disabled)[^>]*>自动化测试<\/button>/);
});

test('expired authorization is visible even with a stored token', () => {
  const html = renderDrawer({ ...child, agy: { state: 'unauthorized', refreshToken: true, checkedAt } });
  assert.match(html, />授权已失效</u);
  assert.doesNotMatch(html, />已授权</u);
});

test('actions that depend on Antigravity authorization are disabled before authorization', () => {
  const html = renderDrawer({ ...child, hasQr: true, agy: { shell: { state: 'manual_qr', checkedAt } } });
  for (const label of ['解锁 GCP', '额度', '已扫完']) {
    assert.match(html, new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`, 'u'));
  }
  assert.match(html, />查看二维码<\/a>/u);
});

test('QR review, unlocking and unverified states do not offer stale scan confirmation', () => {
  for (const [state, label] of [
    ['manual_checking', '系统复核中'],
    ['unlocking', '解锁中'],
    ['manual_confirmed', '扫码待复核'],
    ['qr_unverified', '解锁未核实']
  ]) {
    const html = renderDrawer({
      ...child, hasQr: true, agy: { refreshToken: true, shell: { state, checkedAt } },
      history: [{ ts: checkedAt, action: 'gcpunlock', state, ok: false }]
    });
    assert.match(html, new RegExp(`>${label}<`, 'u'), state);
    assert.doesNotMatch(html, />已扫完<\/button>/u, state);
    assert.match(html, />待核对</u, state);
  }
});
