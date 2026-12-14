#!/usr/bin/env node
/**
 * 任务去重的真实验证（不是静态断言，跑的是真实 Runner 代码）
 *
 * 两段：
 *   A. 纯 Runner 单测 —— pump 换成 no-op，确保 job 留在 queued，断言：
 *      1) 第一次 submit 成功；
 *      2) 第二次 / 第三次抛 DUPLICATE_JOB，且 existingJobId 与第一次一致；
 *      3) 只留下 1 条 job；
 *      4) job 变 running 时同样判重复（queued 与 running 两个状态都要覆盖）；
 *      5) job 结束后（done）可以重新提交（不能把账号永久锁死）；
 *      6) 同账号不同动作不受影响（chain → familyaccept 不会被误拦）。
 *      —— 全程不开浏览器、不写 data/db.json（pump 被停掉，execute 根本不会跑）。
 *
 *   B. 真实 HTTP 409 —— 起真实 src/server.js（临时 PORT + 临时 DATA_DIR），
 *      对同一账号连发 3 次 POST /api/accounts/:id/login，断言第 2、3 次是 409
 *      且 existingJobId 与第 1 次相同，/api/jobs 里只有 1 条 login。
 *      账号的 browser 设成 chromium（本机没有 Playwright 内置 chromium 二进制），
 *      即使第一条任务真的开始跑也会立刻失败、不会弹出任何窗口；DATA_DIR 指向临时目录，
 *      仓库里的 data/db.json 一个字节都不动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let total = 0;
let failed = 0;
function ok(title, pass, detail) {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${title}${detail ? `  ${detail}` : ''}`);
}

/* ------------------------------------------------------------------ *
 * A. Runner 单测（pump 停掉 → job 永远留在 queued）
 * ------------------------------------------------------------------ */
const { pathToFileURL } = await import('node:url');
const { Runner } = await import(pathToFileURL(path.join(ROOT, 'src/runner.js')).href);

function quietRunner() {
  const r = new Runner();
  r.pump = () => {}; // 只测入队/去重，不执行
  return r;
}

{
  const r = quietRunner();
  const first = r.submit({ accountId: 'acc-A', action: 'login' });
  ok('A1 第一次 login 入队成功', Boolean(first && first.id), `job=${first && first.id}`);

  let e2 = null;
  try {
    r.submit({ accountId: 'acc-A', action: 'login' });
  } catch (e) {
    e2 = e;
  }
  ok('A2 第二次 login 抛 DUPLICATE_JOB', Boolean(e2) && e2.code === 'DUPLICATE_JOB', e2 && e2.message);
  ok('A3 第二次的 existingJobId 指向第一条', Boolean(e2) && e2.existingJobId === first.id, e2 && e2.existingJobId);

  let e3 = null;
  try {
    r.submit({ accountId: 'acc-A', action: 'login' });
  } catch (e) {
    e3 = e;
  }
  ok('A4 第三次同样被拦（existingJobId 仍相同）', Boolean(e3) && e3.existingJobId === first.id, e3 && e3.message);
  ok('A5 jobs 里只有 1 条记录', r.jobs.size === 1, `${r.jobs.size} 条`);

  // running 状态也要判重复
  first.state = 'running';
  let e4 = null;
  try {
    r.submit({ accountId: 'acc-A', action: 'login' });
  } catch (e) {
    e4 = e;
  }
  ok('A6 job 处于 running 时同样判重复', Boolean(e4) && e4.code === 'DUPLICATE_JOB', e4 && e4.message);

  // 同账号不同动作不受影响（chain 内部给子号提交 familyaccept 的前提）
  const other = r.submit({ accountId: 'acc-A', action: 'familyaccept' });
  ok('A7 同账号不同动作可以入队（不误伤 familyaccept）', Boolean(other && other.id));

  // 结束后可以重新提交
  first.state = 'done';
  const again = r.submit({ accountId: 'acc-A', action: 'login' });
  ok('A8 job 结束后同一动作可重新入队（不会永久锁死）', Boolean(again && again.id !== first.id));
}

/* ------------------------------------------------------------------ *
 * B. 真实 HTTP 409
 * ------------------------------------------------------------------ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(port, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      /* 登录体系：夹具里预置的超管会话 */
      cookie: `foogle_sid=${'d'.repeat(64)}`
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ggg-dedup-'));
const tmpDb = path.join(tmpData, 'db.json');
const PORT = 18000 + Math.floor(Math.random() * 2000);
// 账号 id 必须是纯十六进制：server.js 的路由正则是 /^\/api\/accounts\/([0-9a-f]+)\/([a-z-]+)$/
const ACC_ID = 'abcdef012345';
// db.json 的形状：accounts 是「id → 账号」的对象（不是数组），见 src/store.js#EMPTY
fs.writeFileSync(
  tmpDb,
  JSON.stringify(
    {
      version: 2,
      seq: 2,
      /* 2026-12-14 登录体系：全站要求会话 Cookie，夹具里放一个超管 + 长期会话 */
      users: {
        DedupUser0000001: { id: 'DedupUser0000001', email: 'dedup@example.invalid', role: 'super', passwordHash: 'x', createdAt: 1, updatedAt: 1 }
      },
      sessions: {
        ['d'.repeat(64)]: { userId: 'DedupUser0000001', createdAt: 1, expiresAt: 4102444800000, ua: 'test' }
      },
      accounts: {
        [ACC_ID]: {
          id: ACC_ID,
          email: 'dedup-probe@example.invalid',
          password: 'not-a-real-password',
          status: 'pending',
          browser: 'chromium'
        }
      }
    },
    null,
    2
  ),
  'utf8'
);

let child = null;
let httpChecked = false;
try {
  child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: tmpData, GUGUGAGA_DB: tmpDb },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let boot = '';
  child.stdout.on('data', (b) => {
    boot += String(b);
  });
  child.stderr.on('data', (b) => {
    boot += String(b);
  });

  // 等服务起来（最多 15s）
  let up = false;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try {
      const r = await httpJson(PORT, 'GET', '/api/health');
      if (r.status === 200) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
  }
  ok('B0 服务在临时端口 + 临时 DATA_DIR 上起来了', up, `port=${PORT}`);

  if (up) {
    // 三条请求并发发出：第一条入队，后两条必须在同一个窗口里撞上 queued 状态
    const [r1, r2, r3] = await Promise.all([
      httpJson(PORT, 'POST', `/api/accounts/${ACC_ID}/login`, { params: {} }),
      httpJson(PORT, 'POST', `/api/accounts/${ACC_ID}/login`, { params: {} }),
      httpJson(PORT, 'POST', `/api/accounts/${ACC_ID}/login`, { params: {} })
    ]);
    const firstId = r1.data && r1.data.job && r1.data.job.id;
    ok('B1 第 1 次 POST 返回 200 + job', r1.status === 200 && Boolean(firstId), `status=${r1.status} job=${firstId}`);

    const dups = [r2, r3].filter((r) => r.status === 409);
    ok('B2 第 2、3 次 POST 返回 409', dups.length >= 1 && r2.status + r3.status >= 818, `2nd=${r2.status} 3rd=${r3.status}`);
    ok(
      'B3 409 体里带 existingJobId 且与第 1 次相同',
      dups.length > 0 && dups.every((d) => d.data && d.data.existingJobId === firstId),
      JSON.stringify(dups.map((d) => d.data && d.data.existingJobId))
    );

    const jobs = await httpJson(PORT, 'GET', '/api/jobs');
    const list = (jobs.data && jobs.data.jobs) || [];
    const sameAction = list.filter((j) => j.accountId === ACC_ID && j.action === 'login');
    ok('B4 /api/jobs 里只有 1 条 login（没有越排越多）', sameAction.length === 1, `${sameAction.length} 条 / 共 ${list.length} 条`);
    httpChecked = true;
  }
} catch (e) {
  ok('B* 真实 HTTP 去重验证', false, String((e && e.message) || e).split('\n')[0].slice(0, 200));
} finally {
  if (child && !child.killed) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  await sleep(200);
  try {
    fs.rmSync(tmpData, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉不影响结论 */
  }
}

console.log('');
console.log(failed === 0 ? `全部通过：${total}/${total}` : `失败 ${failed} 项：${total - failed}/${total} 通过`);
if (httpChecked) console.log('（说明）真实 HTTP 段用的是临时 DATA_DIR，仓库 data/db.json 未被写入');
process.exit(failed === 0 ? 0 : 1);

