#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { config, ensureRuntimeDirs, bootstrapSettings, abs } from '../src/config.js';
import { importAccounts, listAccounts, getAccount, stats as storeStats, STATUS } from '../src/store.js';
import { logger } from '../src/util/log.js';
import { parseProxy, checkProxy, checkProxyGeo } from '../src/proxy.js';
import { fingerprintFor, fingerprintSummary } from '../src/fingerprint.js';
import { runner } from '../src/runner.js';
import { closeAllSessions } from '../src/browser.js';

bootstrapSettings();
ensureRuntimeDirs();

const [cmd, ...args] = process.argv.slice(2);

function usage() {
  console.log(`
sidecar CLI

  node scripts/cli.js list [--status=logged_in] [--secrets]
  node scripts/cli.js import <file.txt|file.json> [--proxy=http://u:p@host:port]
  node scripts/cli.js fingerprint <email>
  node scripts/cli.js proxy-check [--all|--id=<id>]
  node scripts/cli.js run --action=login|chain|family|payments|verify|warmup|probe [--status=pending] [--limit=5] [--headless]
  node scripts/cli.js probe-all
  node scripts/cli.js export [--out=accounts.json] [--secrets]
  node scripts/cli.js stop
`);
}

function flag(name, def = null) {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
}

function arg(i, def = null) {
  const positional = args.filter((a) => !a.startsWith('--') && !a.startsWith('-'));
  return positional[i] ?? def;
}

async function main() {
  switch (cmd) {
    case 'list': {
      const status = flag('status');
      const secrets = flag('secrets', false);
      const rows = listAccounts(status ? { status } : {});
      if (!rows.length) return console.log('（空）');
      console.log(`${'邮箱'.padEnd(34)} ${'状态'.padEnd(14)} ${'代理'.padEnd(30)} ${'2FA'.padEnd(4)} 最近登录`);
      for (const a of rows) {
        const p = a.proxy ? parseProxy(a.proxy) : null;
        const proxy = p ? `${p.protocol}://${p.host}:${p.port}` : '直连';
        const last = a.lastLoginAt ? new Date(a.lastLoginAt).toLocaleString('zh-CN') : '—';
        console.log(
          `${a.email.padEnd(34)} ${(STATUS[a.status] || a.status).padEnd(14)} ${proxy.padEnd(30)} ${(a.totp ? 'Y' : '-').padEnd(4)} ${last}`
        );
        if (secrets) console.log(`   password=${a.password} totp=${a.totp}`);
      }
      console.log(`\n共 ${rows.length} 个；总体:`, JSON.stringify(storeStats()));
      return;
    }

    case 'import': {
      const file = arg(0);
      if (!file) return usage();
      const full = path.isAbsolute(file) ? file : abs(file);
      const text = fs.readFileSync(full, 'utf8');
      const proxy = flag('proxy', '');
      const r = await importAccounts(text, proxy ? { proxy } : {});
      console.log(`导入完成: 新增 ${r.added} / 更新 ${r.updated} / 跳过 ${r.skipped}`);
      return;
    }

    case 'fingerprint': {
      const email = arg(0);
      if (!email) return usage();
      const acc = listAccounts({ q: email })[0];
      if (!acc) return console.log('找不到账号');
      console.log(JSON.stringify(fingerprintSummary(fingerprintFor(acc)), null, 2));
      return;
    }

    case 'proxy-check': {
      const all = flag('all', false);
      const id = flag('id');
      const rows = all ? listAccounts() : id ? [getAccount(id)].filter(Boolean) : listAccounts({ status: '' });
      let ok = 0;
      for (const a of rows) {
        if (!a.proxy) continue;
        const parsed = parseProxy(a.proxy);
        const chk = await checkProxy(parsed, { url: config.proxyCheckUrl, timeoutMs: config.proxyCheckTimeoutMs });
        const geo = chk.ok ? await checkProxyGeo(parsed, { timeoutMs: config.proxyCheckTimeoutMs }) : { ok: false };
        if (chk.ok) ok++;
        console.log(
          `${a.email.padEnd(34)} ${chk.ok ? 'OK ' : 'BAD'} ${String(chk.ip || chk.error || '').padEnd(24)} ${geo.country || ''} ${geo.timezone || ''} ${chk.ms}ms`
        );
      }
      console.log(`\n可用 ${ok}/${rows.filter((r) => r.proxy).length}`);
      return;
    }

    case 'run': {
      const action = flag('action', 'verify');
      const status = flag('status', 'pending');
      const limit = Number(flag('limit', 0)) || 0;
      if (flag('headless', false)) config.headless = true;
      let rows = listAccounts({ status });
      if (limit) rows = rows.slice(0, limit);
      if (!rows.length) return console.log(`没有 status=${status} 的账号`);
      console.log(`排队 ${rows.length} 个 ${action} 任务，并发 ${config.maxConcurrentInstances}`);

      const jobs = rows.map((a) => runner.submit({ accountId: a.id, action, params: {} }));
      const waitAll = () =>
        new Promise((resolve) => {
          const timer = setInterval(() => {
            const done = [...runner.jobs.values()].filter((j) => ['done', 'review', 'failed'].includes(j.state));
            if (done.length >= jobs.length) {
              clearInterval(timer);
              resolve(done);
            }
          }, 1000);
        });
      const done = await waitAll();
      console.log('\n===== 结果 =====');
      for (const j of done) {
        const acc = getAccount(j.accountId);
        console.log(`${(acc?.email || j.accountId).padEnd(34)} ${j.action.padEnd(9)} ${j.state.padEnd(7)} ${(j.result?.detail || j.error || '').slice(0, 80)}`);
      }
      await closeAllSessions();
      return;
    }

    case 'probe-all': {
      const rows = listAccounts();
      const jobs = rows.map((a) => runner.submit({ accountId: a.id, action: 'probe', params: {} }));
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          const done = [...runner.jobs.values()].filter((j) => ['done', 'review', 'failed'].includes(j.state));
          if (done.length >= jobs.length) {
            clearInterval(timer);
            resolve();
          }
        }, 1000);
      });
      console.table(rows.map((a) => ({ email: a.email, status: a.status, detail: a.statusDetail })));
      await closeAllSessions();
      return;
    }

    case 'export': {
      const secrets = flag('secrets', false);
      const out = flag('out', 'accounts-export.json');
      const rows = listAccounts().map((a) => ({
        email: a.email,
        password: secrets ? a.password : undefined,
        totp: secrets ? a.totp : undefined,
        proxy: a.proxy,
        status: a.status,
        statusDetail: a.statusDetail,
        lastLoginAt: a.lastLoginAt,
        stats: a.stats
      }));
      fs.writeFileSync(abs(out), JSON.stringify(rows, null, 2), 'utf8');
      console.log(`导出 ${rows.length} 条 → ${abs(out)}`);
      return;
    }

    case 'stop': {
      const n = await closeAllSessions();
      console.log(`已关闭 ${n} 个实例`);
      return;
    }

    default:
      return usage();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    logger.error(e.message);
    process.exit(1);
  });
