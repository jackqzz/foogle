import {chromium} from 'playwright-core';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const html = read('src/qr-queue.html').replace('<!-- QR_REPORT -->',()=>read('src/qr-report.html'));
const browser = await chromium.launch({channel:'chrome'});
const now = 1800000000000;
const make = id => ({id,email:`${id}@example.test`,state:'manual_qr',claimedByMe:true,claimedBy:'Alice',claimed:true,
  hasQr:true,mtime:now-299000,refresh:1,refreshLimit:3,sessionId:'s'+id,qrUrl:'https://example.test/mock'});
const history = (id,status)=>({id:'s'+id,accountId:id,email:`${id}@example.test`,owner:'Alice',status,
  createdAt:now-298000,claimedAt:now-297000,resolvedAt:status==='claimed'?0:now,detail:'最近记录'});
const image = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><pattern id="p" width="8" height="8" patternUnits="userSpaceOnUse"><path d="M0 0h4v4H0zM4 4h4v4H4z"/></pattern></defs><rect width="100" height="100" fill="url(#p)"/></svg>`;
try {
  for (const single of [false,true]) {
    const page=await browser.newPage({viewport:{width:1280,height:900}});
    page.setDefaultTimeout(3000);
    const errors=[],actions=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.clock.install({time:new Date(now)});
    await page.clock.pauseAt(new Date(now+1000));
    let item=make('abc'), sessions=[history('abc','claimed')], candidates=[];
    const other=[{...make('ddd'),state:'unlocking',detail:'验证中'}, {...make('eee'),state:'generating',hasQr:false,deliveryStartedAt:now-70000}];
    await page.route('**/*',route=>{
      const request=route.request();
      const {pathname}=new URL(request.url());
      if (request.method()==='POST') {
        actions.push([pathname,request.postDataJSON()]);
        return route.fulfill({json:{ok:true}});
      }
      if (pathname==='/qr/abc'||pathname==='/qrs') return route.fulfill({contentType:'text/html',body:html});
      if (['/qr-queue.js','/qr-queue.css','/qr-check.js'].includes(pathname)) return route.fulfill({contentType:pathname.endsWith('js')?'text/javascript':'text/css',body:read('public'+pathname)});
      if (pathname.endsWith('qr.png')) return route.fulfill({contentType:'image/svg+xml',body:image});
      const common={ok:true,serverTime:now,sessions};
      if (single && pathname.endsWith('qr-status')) return route.fulfill({json:{...common,...item}});
      if (!single && pathname==='/api/qr-queue') {
        const items=(item?[item,...other]:[...other]).sort((a,b)=>(a.at??now)-(b.at??now));
        return route.fulfill({json:{...common,items,candidates,stats:{},today:3,me:{id:'a',email:'Alice',role:'admin'}}});
      }
      return route.abort();
    });
    await page.goto('http://offline.test/'+(single?'qr/abc':'qrs'));
    const card=page.locator('#qr-abc');
    const update=async()=>{
      await page.locator('#refresh-queue').click();
      await page.locator('#refresh-queue[aria-busy=false]').waitFor();
    };
    await card.waitFor();
    assert.equal(await card.locator('details:not([open])').count(),1);
    await card.locator('summary').click();
    await update();
    assert.equal(await card.locator('details[open]').count(),1);
    assert.match(await card.innerText(),/00:01/);
    await page.clock.fastForward(1100);
    assert.match(await card.innerText(),/已过期/);
    assert.equal(await card.locator('.verification-link').count(),0);
    assert.equal(await card.locator('[data-action=done]:enabled').count(),0);
    assert.equal(actions.length,0);
    assert.equal(await card.locator('[data-action=refresh]:enabled').count(),2);
    if(!single){
      assert.match(await page.locator('#qr-eee').innerText(),/重试/);
      await page.locator('#queue-filters').getByText(/已过期/).click();
      assert.equal(await page.locator('.qr-card:visible').count(),1);
      await page.locator('#queue-filters').getByText(/全部/).click();
    }
    if(process.env.QR_REPORT_PREVIEW) await page.screenshot({path:`${process.env.QR_REPORT_PREVIEW}/${single?'one':'queue'}.png`,fullPage:true});
    await page.setViewportSize({width:320,height:740});
    assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
    item={...item,refreshRequested:true,deliveryStartedAt:now,hasQr:false};
    await card.locator('.expired-overlay button').click();
    await card.getByText(/正在刷新/).first().waitFor();
    assert.equal(actions.length,1);
    assert.equal(actions[0][1].sessionId,'sabc');
    if (!single) {
      const cardOrder=()=>page.locator('#queue-items .qr-card').evaluateAll(cards=>cards.map(c=>c.id));
      assert.deepEqual(await cardOrder(),['qr-abc','qr-ddd','qr-eee']);
      // 换新后服务端按最新出码时间把 abc 排到队尾，页面应在原位换图。
      item={...make('abc'),at:now+1000,mtime:now,sessionId:'new-abc',refresh:2};
      sessions=[{...history('abc','claimed'),id:item.sessionId,refreshIdx:2}];
      await update();
      assert.deepEqual(await cardOrder(),['qr-abc','qr-ddd','qr-eee']);
      assert.equal(await card.locator('img').getAttribute('data-mtime'),String(now));
      assert.match(await card.innerText(),/第 3 张码/);
      other.splice(0,1,{...make('fff'),at:now+500});
      await update();
      assert.deepEqual(await cardOrder(),['qr-abc','qr-eee','qr-fff']);
    }
    item={...make('abc'),sessionId:item.sessionId,state:'unlocking',mtime:now-600000};
    await update();
    assert.doesNotMatch(await card.innerText(),/已过期/);
    assert.equal(await card.locator('[data-action=refresh]').count(),0);
    sessions=[{...history('abc','confirmed'),id:item.sessionId}];
    item=single?{...item,state:'clean',requestProbe:{ok:true}}:null;
    await update();
    assert.match(await card.innerText(),/解锁成功/);
    await page.clock.fastForward(5100);
    assert.equal(await card.isVisible(),single);
    if (!single) {
      item={...make('abc'),state:'generating',hasQr:false,deliveryStartedAt:now+2000,sessionId:''};
      await update();
      item=null;
      sessions=[{...history('abc','system_error'),id:'second',resolvedAt:now+3000,detail:'出码等待超时'},...sessions];
      await update();
      assert.match(await card.innerText(),/出码等待超时/);
      assert.equal(await card.locator('.failure').count(),0);
      await card.getByText('收起结果').click();
      assert.equal(await card.count(),0);
      const idle={id:'abc',email:'abc@example.test',authorized:true,busy:false};
      candidates=[idle];
      await update();
      assert.equal(await card.count(),1);
      assert.equal(await card.locator('img,.qr-clock,[data-action=done]').count(),0);
      candidates=[{...idle,claimed:true,claimedByMe:true,claimId:'lease1'}];
      await card.getByRole('button',{name:'认领账号'}).click();
      await card.locator('[data-action=release]').waitFor();
      assert.match(await card.innerText(),/未拉起/);
      assert.equal(actions.at(-1)[0],'/api/accounts/abc/qr-claim');
      const count=actions.length;
      await card.getByRole('button',{name:'自动化测试'}).click();
      const check=page.getByRole('dialog',{name:'扫码状态自测'});
      assert.match(await check.innerText(),/模拟数据/);
      assert.match(await check.innerText(),/全部通过/);
      assert.match(await check.innerText(),/复核失败/);
      assert.match(await check.innerText(),/超时/);
      assert.ok(await check.evaluate(node=>node.scrollWidth<=node.clientWidth));
      await check.getByRole('button',{name:'关闭'}).click();
      assert.equal(actions.length,count);
      assert.match(await card.innerText(),/未拉起/);
      await card.getByRole('button',{name:'解锁 GCP',exact:true}).click();
      await card.locator('[data-action=release]:enabled').waitFor();
      assert.deepEqual(actions.at(-1),['/api/accounts/abc/gcpunlock',{claimId:'lease1'}]);
      candidates.push({...idle,id:'bbb',claimed:true,claimedByMe:true,claimId:'lease2'},
        {...idle,id:'ccc',claimed:false});
      await update();
      const beforeBatch=actions.length;
      await page.getByRole('button',{name:'解锁已认领账号'}).click();
      await page.locator('#unlock-all:enabled').waitFor();
      assert.deepEqual(actions.slice(beforeBatch).sort(),[
        ['/api/accounts/abc/gcpunlock',{claimId:'lease1'}],
        ['/api/accounts/bbb/gcpunlock',{claimId:'lease2'}]
      ]);
      candidates=[idle];
      await card.locator('[data-action=release]').click();
      await card.getByRole('button',{name:'认领账号'}).waitFor();
      assert.equal(actions.at(-1)[1].claimId,'lease1');
      const before=await page.locator('.qr-card').evaluateAll(cards=>cards.map(c=>c.id));
      candidates=[];
      item={...make('abc'),mtime:now};
      await update();
      assert.deepEqual(await page.locator('.qr-card').evaluateAll(cards=>cards.map(c=>c.id)),before);
      assert.equal(await card.locator('img').count(),1);
    } else {
      item={...item,state:'qr_error',checkedAt:now+20000,detail:'生成失败'};
      await update();
      assert.doesNotMatch(await card.innerText(),/解锁成功/);
    }
    assert.deepEqual(errors,[]);
    await page.close();
  }
} finally {await browser.close();}
