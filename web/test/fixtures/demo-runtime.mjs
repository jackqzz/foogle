import assert from 'node:assert/strict';
import { liveSessions } from '../../../src/browser.js';
import { runner } from '../../../src/runner.js';
import { addHistory } from '../../../src/store.js';
import { logger } from '../../../src/util/log.js';

const jobRows = [
  ['aurora', 'launch', 'done', '北美家庭工作台已就绪'],
  ['aurora', 'login', 'done', '已核对登录态与预期邮箱'],
  ['bay', 'login', 'done', '付款与家庭状态已同步'],
  ['alex', 'familyaccept', 'done', '家庭名单中已出现此成员'],
  ['cedar', 'verify', 'review', '已有登录会话，邮箱等待复核'],
  ['ellis', 'precheck', 'failed', '示例登录遇到人机验证，已归档'],
  ['ridge', 'verify', 'failed', '状态核对超过等待时限'],
  ['grove', 'familysetup', 'done', '家庭组已建立，套餐共享待开启'],
  ['della', 'cloudcheck', 'done', 'Cloud Shell 终端页已打开'],
  ['wren', 'login', 'cancelled', '等待期间取消任务'],
  ['meadow', 'login', 'review', '当前登录需要二次验证码'],
  ['quinn', 'cloudcheck', 'failed', '示例云服务拒绝访问'],
  ['orbit', 'family', 'done', '已核对家庭邀请结果'],
  ['zane', 'familyaccept', 'done', '已加入 Orbit 家庭组'],
  ['bay', 'payments', 'done', '付款资料状态已更新'],
  ['aurora', 'agprobe', 'failed', '探测等待超时，保留上次核对结果'],
  ['tide', 'verify', 'done', '已核对浏览器身份与登录状态'],
  ['vera', 'login', 'review', '登录页等待扫码，后续状态待核对'],
  ['rue', 'close', 'done', '浏览器实例已关闭'],
  ['jules', 'precheck', 'failed', '归档账号的示例复检未通过'],
  ['mica', 'verify', 'review', 'Cookie 存在，页面身份仍待确认'],
  ['kite', 'close', 'done', '窗口已关闭，保留本地记录'],
  ['harbor', 'family', 'cancelled', '成员名单调整后取消任务'],
  ['tess', 'verify', 'cancelled', '暂停归档账号的复核任务'],
  ['mika', 'containerscan', 'done', '示例池成员与会话名单已核对'],
  ['ivy', 'cloudcheck', 'done', '示例终端连接正常'],
  ['aurora', 'agauth', 'done', '演示授权记录已更新'],
  ['spruce', 'probe', 'done', '已记录 Google One 存储套餐'],
  ['faye', 'login', 'manual', '请确认演示登录步骤后继续'],
  ['uma', 'shellunlock', 'manual', '请确认演示终端已就绪'],
  ['xiu', 'gcpunlock', 'qr-review', '样例扫码结果等待系统复核', 2],
  ['jade', 'probe', 'running', '正在汇总家庭和续费记录'],
  ['noa', 'familyaccept', 'running', '正在核对家庭邀请状态'],
  ['quartz', 'launch', 'running', '正在准备演示窗口'],
  ['lee', 'login', 'queued', '等待同池的任务完成'],
  ['shan', 'launch', 'queued', '等待可用的浏览器窗口'],
  ['gray', 'familyaccept', 'queued', '等待核对家庭邀请'],
  ['nico', 'cloudcheck', 'queued', '等待同池的任务完成'],
  ['sol', 'verify', 'queued', '等待身份核对'],
  ['tide', 'payments', 'queued', '等待检查付款资料'],
  ['vera', 'login', 'done', '本批登录已经核对', 0],
  ['vera', 'agauth', 'done', '本批授权记录已更新', 1],
  ['vera', 'gcpunlock', 'qr-waiting', '样例二维码等待认领', 2],
  ['aurora', 'payments', 'payment-review', '请在浏览器确认关闭付款资料。系统将在 90 秒内观察结果']
];

const actionLabels = {
  launch: '启动窗口', close: '关闭窗口', login: '登录', verify: '登录态核对',
  familyaccept: '接受邀请', family: '家庭邀请', familysetup: '家庭组设置', payments: '付款检查',
  precheck: '账号复检', cloudcheck: '云检测', shellunlock: '终端验证', containerscan: '池内对账',
  agprobe: '反重力探测', agauth: '反重力授权', probe: '状态检查', gcpunlock: 'GCP 解锁'
};

const phaseLevels = {
  done: 'ok', queued: 'info', failed: 'error', manual: 'warn', running: 'step', review: 'warn', cancelled: 'dim',
  'payment-review': 'warn', 'qr-waiting': 'warn', 'qr-review': 'info'
};
const runningPhases = ['running', 'manual', 'payment-review', 'qr-waiting', 'qr-review'];
const importBatch = { batch: 'imp-demo-dec14', steps: ['login', 'agauth', 'gcpunlock'] };

function stubSession(key, closed = false) {
  liveSessions.set(key, {
    kind: 'roxy', sessionKey: key, page: { isClosed: () => closed }, context: {},
    close: async () => { closed = true; }
  });
}

function seedLog(level, message, ts, meta) {
  logger[level](message, meta).ts = ts;
}

function finishJob(job, state, detail) {
  if (job.slot === 'par') runner.activeParallel--;
  if (job.slot === 'normal') runner.active--;
  job.slot = null;
  const ok = state === 'done';
  Object.assign(job, { state, endedAt: Date.now(), result: { ok, detail }, error: ok ? '' : detail });
  runner.emit('job', job);
}

function waitForDemoAnswer(job, parentId, message) {
  job.manual = { parentId, message };
  runner.manualSteps.set(job.id, {
    parentId, accountId: job.accountId,
    finish(answer) {
      if (!runner.manualSteps.delete(job.id)) return;
      delete job.manual;
      const confirmed = answer === 'done';
      const detail = confirmed ? '已确认演示任务' : '已结束演示任务';
      finishJob(job, confirmed ? 'done' : 'cancelled', detail);
      logger[confirmed ? 'ok' : 'info'](detail, { accountId: job.accountId, jobId: job.id });
    }
  });
}

export async function seedDemoRuntime(now, { masters, children, standalone }, pools) {
  const accounts = new Map([...masters, ...children, ...standalone].map(account => [account.key, account]));
  for (const key of ['aurora', 'bay', 'jade', 'yun']) stubSession(accounts.get(key).id);
  for (const pool of pools.slice(0, 4)) stubSession(`pool:${pool.id}`);
  stubSession(accounts.get('cedar').id, true);
  stubSession(`pool:${pools[4].id}`, true);

  seedLog('info', '已装载演示账号和独立的本地数据库', now - 60 * 60_000);
  seedLog('ok', '代理表已装载 18 条样例，其中 12 条已有归属', now - 59 * 60_000);
  seedLog('warn', '北美共享池已满，归档成员仍保留在明细中', now - 58 * 60_000);
  seedLog('dim', '窗口状态缓存包含已关闭的实例记录', now - 57 * 60_000);

  // Queued jobs remain available for inspection without dispatching the real runner.
  runner.pump = () => {};
  for (const [index, [key, action, phase, detail, step]] of jobRows.entries()) {
    const account = accounts.get(key);
    assert.ok(account, key);
    const id = (0xd300_0000_0001 + index).toString(16);
    const state = runningPhases.includes(phase) ? 'running' : phase;
    const createdAt = now - (jobRows.length - index) * 83_000;
    const startedAt = state === 'queued' || state === 'cancelled' ? 0 : createdAt + 1_000;
    const endedAt = ['queued', 'running'].includes(state) ? 0 : (startedAt || createdAt) + 1_500 * (index % 15 + 1);
    const parentId = phase === 'manual' ? accounts.get(account.parentKey).id : '';
    const slot = state === 'running' && !phase.startsWith('qr-')
      ? (['shellunlock', 'familyaccept'].includes(action) ? 'par' : 'normal') : null;
    const job = {
      id, accountId: account.id, action, state, createdAt, startedAt, endedAt, slot,
      params: {
        ...(parentId ? { containerParent: parentId } : {}),
        ...(step != null ? { auto: true, chain: { ...importBatch, step } } : {})
      },
      result: endedAt && state !== 'cancelled' ? { ok: state === 'done', detail } : null,
      error: ['failed', 'cancelled'].includes(state) ? detail : ''
    };
    runner.jobs.set(id, job);
    if (state === 'queued') runner.queue.push(job);
    if (slot === 'par') runner.activeParallel++;
    if (slot === 'normal') runner.active++;
    if (parentId) waitForDemoAnswer(job, parentId, detail);
    if (phase === 'payment-review') job.manual = { kind: 'payments', message: detail };

    const meta = { accountId: account.id, jobId: id };
    seedLog('info', `${account.email} · ${actionLabels[action]}任务已登记`, createdAt, meta);
    seedLog(phaseLevels[phase], `${account.label} · ${detail}`, endedAt || createdAt + 1_000, meta);
    if (endedAt && state !== 'cancelled') {
      await addHistory(account.id, {
        action, ok: state === 'done', ts: endedAt, detail,
        ...(state === 'review' ? { state: 'session_unconfirmed' } : {})
      });
    }
  }

  const stopAll = runner.stopAll.bind(runner);
  runner.stopAll = async () => {
    for (const job of runner.queue.splice(0)) finishJob(job, 'cancelled', '演示队列已停止');
    for (const job of runner.jobs.values()) {
      if (job.state === 'running' && !job.manual?.parentId) {
        delete job.manual;
        finishJob(job, 'cancelled', '演示任务已停止');
      }
    }
    return stopAll();
  };

  seedLog('step', '已载入任务、日志和概览提醒', now - 30_000);
  seedLog('info', '演示模式已就绪，外部动作已停用', now - 20_000);
}
