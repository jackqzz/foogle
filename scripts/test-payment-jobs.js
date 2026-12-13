import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.GUGUGAGA_DB = join(mkdtempSync(join(tmpdir(),'payments-jobs-')), 'fixture.json');
const account = {id:'fixture',email:'offline@example.test',role:'master',history:[]};
writeFileSync(process.env.GUGUGAGA_DB,JSON.stringify({version:2,seq:1,accounts:{fixture:account},proxies:{},poolContainers:{}}));
const { Runner } = await import('../src/runner.js');

for (const [state,expected] of [['need_reauth','review'],['payment_review','review'],['unconfirmed','review'],['blocked','failed'],['no_transition','failed'],['closed','done']]) {
  for (const action of ['payments','chain']) {
    test(`${action} reports ${state} as ${expected}`, async()=>{
      const runner = new Runner();
      const pay = {state,ok:state==='closed',detail:'付款测试',step:'payments'};
      runner.handle = async()=>action==='payments'?pay:{ok:true,steps:[{step:'family',ok:true},pay],detail:'组合任务'};
      const job = await runner.execute({action,accountId:'fixture',params:{}});
      assert.equal(job.state,expected);
      if (expected!=='done') {
        assert.equal(job.result.ok,false);
        assert.match(job.result.detail,/付款测试/);
      }
    });
  }
}
