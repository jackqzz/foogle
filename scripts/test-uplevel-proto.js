/**
 * ulevel-proto golden-template 契约：生成的 RPC inner 必须与 2026-12-03 mohlke
 * 抓链载荷深度一致（null 位序/数字骨架/嵌套结构一个都不能差）。
 * 数据集不抓自线上——capture 快照已抽象成内联 golden，手机号/TL/码为抓包原值。
 */
import assert from 'node:assert';

const TL1 = 'AAxq8nuVKZIDvf0mFZeNeY5Wt5Yb6ADmmvOj0nNuTB5dgKlkZlkfmaCtyVEfJmBK';
const TL2 = 'AAxq8nvS2U2AcUHIykjJugZ00y115icfNe0AvpW3HYFJIty0CyacboVdFllZ-DZ-';
const CONTINUE = `https://accounts.google.com/uplevelingstep/selection?TL=${TL1}&authuser=2&flowName=GlifWebSignIn&sarp=1&scc=1`;

// 抓包原文（已 decode 的 inner JSON 字符串）
const GOLDEN_PHONE = `[1,1,null,[17,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,["SMS","+447366628934","gb",null,null,null,null,null,null,null,2,2,1]],[null,null,null,null,"${CONTINUE}"],null,[[["TL","${TL2}"],["cid","1"],["continue","${CONTINUE}"],["flowName","GlifWebSignIn"]],"accounts.google.com","/v3/signin/challenge/iap"],null,[]]`;
const GOLDEN_CODE = `[1,1,null,[17,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[null,null,null,"680875",null,2,null,null,null,null,2,3,1]],[null,null,null,null,"${CONTINUE}"],null,[[["TL","${TL2}"],["cid","1"],["continue","${CONTINUE}"],["flowName","GlifWebSignIn"]],"accounts.google.com","/v3/signin/challenge/iap/verify"],null,[]]`;

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
};

// 直接测内部构造器——模块未导出，用 evaluate-free 方式：重新 import 并借 collectCtx 路径不测，
// 改为导出测试钩子。先看模块有没有 __test__ 导出。
const mod = await import('../src/google/uplevel-proto.js');

t('模块暴露测试钩子或内部构造器可测', () => {
  assert.ok(typeof mod.submitPhoneProto === 'function', 'submitPhoneProto 导出');
});

// golden 深度对照：通过劫持 page.evaluate 捕获 body 来重建 inner
function mockPage(url, stash) {
  return {
    __url: url,
    __uplevelCtx: stash,
    url() { return this.__url; },
    async evaluate(fn, arg) {
      if (arg && arg.body) {
        // 捕获 fireRpc 的 body，解码 f.req
        this.__captured = arg.body;
        return { status: 200, body: 'wrb.fr' };
      }
      // extractAtToken 路径
      return 'MOCK_AT:123';
    }
  };
}

function decodeInner(body) {
  const m = /f\.req=([^&]+)/.exec(body);
  const freq = JSON.parse(decodeURIComponent(m[1]));
  return JSON.parse(freq[0][0][1]);
}

const ctxStash = { selectionUrl: CONTINUE, authuser: '2' };
const iapUrl = `https://accounts.google.com/v3/signin/challenge/iap?TL=${TL2}&authuser=2`;
const verifyUrl = `https://accounts.google.com/v3/signin/challenge/iap/verify?TL=${TL2}&authuser=2`;

t('B4hajb 手机号 inner 与抓链逐字节一致', async () => {
  const page = mockPage(iapUrl, ctxStash);
  await mod.submitPhoneProto(page, '+447366628934');
  const inner = JSON.stringify(decodeInner(page.__captured));
  assert.strictEqual(inner, GOLDEN_PHONE);
});

t('B4hajb 手机号无 + 前缀自动补', async () => {
  const page = mockPage(iapUrl, ctxStash);
  await mod.submitPhoneProto(page, '447366628934');
  const inner = JSON.stringify(decodeInner(page.__captured));
  assert.strictEqual(inner, GOLDEN_PHONE);
});

t('B4hajb 验证码 inner 与抓链逐字节一致', async () => {
  const page = mockPage(verifyUrl, ctxStash);
  await mod.submitCodeProto(page, '680875');
  // 最后一次捕获是 B4hajb（WZfWSd 先发）
  const inner = JSON.stringify(decodeInner(page.__captured));
  assert.strictEqual(inner, GOLDEN_CODE);
});

t('缺 selectionUrl → collectCtx null → 协议不可用（回落 DOM）', async () => {
  const page = mockPage(iapUrl, {});
  const r = await mod.submitPhoneProto(page, '+447366628934');
  assert.strictEqual(r.ok, false);
  assert.match(r.detail, /上下文/);
});

t('WZfWSd 就绪信标结构 [1,17]', async () => {
  const page = mockPage(verifyUrl, ctxStash);
  let first;
  const orig = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    const r = await orig(fn, arg);
    if (!first && arg?.body) first = arg.body;
    return r;
  };
  await mod.submitCodeProto(page, '680875');
  const inner = decodeInner(first);
  assert.deepStrictEqual(inner, [1, 17]);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
