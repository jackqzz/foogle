/**
 * probe-proto 夹具测试：mock fetch 喂 SSR HTML，验证提取语义与回落契约。
 * 关键验证点：行结构还原 / memberRefs href / 并行邮箱富化 / 空壳回落 null。
 */
import assert from 'node:assert';
import { probeFamilyProto, probePaymentsProto, probeSubscriptionProto, extractAnchors } from '../src/google/probe-proto.js';

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
};

function mockPage(routeMap, startUrl = 'https://myaccount.google.com/family/details') {
  return {
    _url: startUrl,
    url() { return this._url; },
    async goto(u) { this._url = u; return null; },
    async evaluate(fn, arg) {
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (u) => {
        const key = Object.keys(routeMap).find((k) => u.startsWith(k));
        const r = key ? routeMap[key] : null;
        if (!r) return { ok: false, status: 404, url: u, text: async () => '' };
        return { ok: true, status: 200, url: r.finalUrl || u, text: async () => r.html };
      };
      try { return await fn(arg); } finally { globalThis.fetch = origFetch; }
    }
  };
}

const FAMILY_HTML = `<html><body>
<div>Family manager</div>
<a href="https://myaccount.google.com/family/member/g/111">Alice Member</a>
<a href="https://myaccount.google.com/family/member/g/222">Bob Member</a>
<div>Alice</div><div>Member</div>
<div>Bob</div><div>Member</div>
<a href="https://myaccount.google.com/family/stopgoogleonesharing">stop</a>
</body></html>`;

const MEMBER_A_HTML = '<html><body><div>alice.foo@gmail.com</div><div>Alice</div></body></html>';
const MEMBER_B_HTML = '<html><body><div>Bob</div><div>bob.bar@gmail.com details</div></body></html>';

await t('manager 态：成员/邮箱/共享全开提取', async () => {
  const page = mockPage({
    'https://myaccount.google.com/family/details': { html: FAMILY_HTML },
    'https://myaccount.google.com/family/member/g/111': { html: MEMBER_A_HTML },
    'https://myaccount.google.com/family/member/g/222': { html: MEMBER_B_HTML }
  });
  const r = await probeFamilyProto(page, 'https://myaccount.google.com/family/details');
  assert.ok(r, '应返回结果');
  assert.strictEqual(r.state, 'manager');
  assert.strictEqual(r.memberCount, 2);
  assert.strictEqual(r.memberRefs.length, 2);
  assert.strictEqual(r.memberRefs[0].email, 'alice.foo@gmail.com');
  assert.strictEqual(r.memberRefs[1].email, 'bob.bar@gmail.com');
  assert.strictEqual(r.sharing, 'on');
  assert.strictEqual(r.proto, true);
});

await t('SSR 空壳 → null 回落', async () => {
  const page = mockPage({ 'https://myaccount.google.com/family/details': { html: '<html><body><script>boot</script></body></html>' } });
  const r = await probeFamilyProto(page, 'https://myaccount.google.com/family/details');
  assert.strictEqual(r, null);
});

await t('no_family 态：Create family 文案', async () => {
  const html = '<html><body><div>Create family</div><p>Get started with family sharing features and more stuff here yes</p><div>a</div><div>b</div><div>c</div><div>d</div><div>e</div><div>f</div><div>g</div></body></html>';
  const page = mockPage({ 'https://myaccount.google.com/family/details': { html } });
  const r = await probeFamilyProto(page, 'https://myaccount.google.com/family/details');
  assert.ok(r);
  assert.strictEqual(r.state, 'no_family');
});

await t('登录跳转 → not_logged_in', async () => {
  const page = mockPage({ 'https://myaccount.google.com/family/details': { html: '<html></html>', finalUrl: 'https://accounts.google.com/v3/signin/x' } });
  const r = await probeFamilyProto(page, 'https://myaccount.google.com/family/details');
  assert.strictEqual(r.state, 'not_logged_in');
});

await t('payments：signup 跳转 → closed_or_none', async () => {
  const page = mockPage({ 'https://pay.google.com': { html: '<html><body>x</body></html>', finalUrl: 'https://pay.google.com/gp/w/u/0/home/signup' } }, 'https://pay.google.com/gp/w/u/0/home/settings');
  const r = await probePaymentsProto(page, 'https://pay.google.com/gp/w/u/0/home/settings');
  assert.strictEqual(r.state, 'closed_or_none');
});

await t('payments：Close payments profile → open', async () => {
  const html = '<html><body><div>Settings</div><span>Close payments profile</span><div>a</div></body></html>';
  const page = mockPage({ 'https://pay.google.com': { html } }, 'https://pay.google.com/gp/w/u/0/home/settings');
  const r = await probePaymentsProto(page, 'https://pay.google.com/gp/w/u/0/home/settings');
  assert.strictEqual(r.state, 'open');
});

await t('subscriptions：Renews 行提取 + one 套餐', async () => {
  const subHtml = '<html><body><div>YouTube Premium</div><div>Family subscription</div><div>Renews on Jan 1, 2027</div><div>filler1</div><div>filler2</div><div>filler3</div><div>filler4</div><div>filler5</div></body></html>';
  const oneHtml = '<html><body><div>Current plan</div><div>Google AI</div><div>Ultra</div><div>Member since Jun 1, 2026</div></body></html>';
  const page = mockPage({
    'https://myaccount.google.com/subscriptions': { html: subHtml },
    'https://one.google.com/home': { html: oneHtml }
  }, 'https://myaccount.google.com/subscriptions');
  const r = await probeSubscriptionProto(page);
  assert.ok(r);
  assert.strictEqual(r.state, 'active');
  assert.strictEqual(r.items.length, 2);
  const yt = r.items.find((x) => x.name === 'YouTube Premium');
  assert.ok(yt, 'YouTube Premium 抓到');
  assert.match(yt.renew, /Renews on/);
  const ai = r.items.find((x) => /Google AI/.test(x.name));
  assert.ok(ai, 'Google AI Ultra 抓到');
  assert.strictEqual(ai.memberSince, 'Jun 1, 2026');
});

await t('extractAnchors：href+文本提取', async () => {
  const as = extractAnchors('<a href="https://x.com/family/member/g/999">Name <b>Member</b></a>');
  assert.strictEqual(as.length, 1);
  assert.strictEqual(as[0].href, 'https://x.com/family/member/g/999');
  assert.match(as[0].text, /Name/);
});

await t('真实 SSR 相对路径 href + 排除管理员自身 + This plan is being shared 判据', async () => {
  const realSsrHtml = `<html><body>
    <a href="family/member/g/100"><div>Iveris Dovranthorne</div><div>Family manager</div></a>
    <a href="family/member/g/111"><div>Hadriel Ormford</div><div>Member</div></a>
    <a href="family/member/g/222"><div>Warren Jarman</div><div>Member</div></a>
    <div>Google AI Ultra</div>
    <div>This plan is being shared with your family</div>
    <a href="family/stopgoogleonesharing">Stop sharing</a>
  </body></html>`;
  const page = mockPage({
    'https://myaccount.google.com/family/details': { html: realSsrHtml, finalUrl: 'https://myaccount.google.com/family/details?hl=en' },
    'https://myaccount.google.com/family/member/g/111': { html: '<html><body><div>manager.owner@gmail.com</div><div>hadriel@gmail.com</div></body></html>' },
    'https://myaccount.google.com/family/member/g/222': { html: '<html><body><div>warren@gmail.com</div></body></html>' }
  });
  const r = await probeFamilyProto(page, 'https://myaccount.google.com/family/details', { accountEmail: 'manager.owner@gmail.com' });
  assert.ok(r, '相对路径不应触发 Invalid URL 回落');
  assert.strictEqual(r.proto, true);
  assert.strictEqual(r.state, 'manager');
  assert.strictEqual(r.memberCount, 2);
  assert.strictEqual(r.memberRefs.length, 2, '应剔除 Family manager 本人锚点');
  assert.strictEqual(r.memberRefs[0].name, 'Hadriel Ormford');
  assert.strictEqual(r.memberRefs[0].href, 'https://myaccount.google.com/family/member/g/111');
  assert.strictEqual(r.memberRefs[0].email, 'hadriel@gmail.com', '应过滤掉母号自身邮箱');
  assert.strictEqual(r.memberRefs[1].email, 'warren@gmail.com');
  assert.strictEqual(r.sharing, 'on');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
