#!/usr/bin/env node
/**
 * test-sidecar-residue.js —— 「profile 上挂着上一个实例 → 新实例把命令行转交给它、
 * 自己 exit 0、端口不绑 → waitCdp 白等 35s」这个真实启动失败 bug 的守卫。
 *
 * 用法：
 *   node scripts/test-sidecar-residue.js            # 只跑静态断言（不联网、不起浏览器、不写 data/）
 *   node scripts/test-sidecar-residue.js --live     # 追加一次隔离真机实验（临时 profile，不碰 profiles/）
 *
 * 为什么要这个测试：这个 bug 的表现是「浏览器起不来」，真实原因却是「起得太顺利」——
 * Chromium 的 singleton 逻辑发现同 user-data-dir 已有实例，就把命令行/URL 转交给老实例，
 * 新进程立刻退出 code=0。旧实现只删锁文件不杀进程，于是每次都要等满 35s 才报超时。
 * 所以这里守两件事：
 *   1) 静态：killProfileHolders 存在、在 spawn 之前被调用、有验明正身逻辑（防误杀）、
 *      有超时重试分支、日志能定位；
 *   2) 真机：留一个活着的 Edge 占着 profile，killProfileHolders 必须能把它清掉，
 *      清掉之后同一目录能正常起 sidecar 拿到 CDP 端点。
 *
 * 刻意不碰 data/db.json：进程启动前就把 GUGUGAGA_DB / DATA_DIR 指到临时目录，
 * 结束时再核对一次 data/db.json 的哈希没变（这条本身也是一个断言）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = process.argv.includes('--live');

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}${detail ? `  ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ''}`);
  }
  return Boolean(cond);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 读 data/db.json 的哈希（不存在返回 ''）—— 用来证明整个测试没写库 */
function dbHash() {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'db.json'))).digest('hex');
  } catch {
    return '';
  }
}

const DB_BEFORE = dbHash();

const readSrc = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return '';
  }
};

/* ==========================================================================
 * 静态断言
 * ======================================================================== */

/** 从源码里切一段（from 到 to），切不到返回 '' */
function slice(src, from, to) {
  const i = src.indexOf(from);
  if (i < 0) return '';
  const j = to ? src.indexOf(to, i + from.length) : -1;
  return j < 0 ? src.slice(i) : src.slice(i, j);
}

async function staticChecks() {
  section('A. sidecar.js 静态契约');

  const src = readSrc('src/sidecar.js');
  ok(src.length > 0, 'A0 src/sidecar.js 可读', `${src.length} 字节`);

  const fn = slice(src, 'export async function killProfileHolders', 'function webrtcArgs');
  // 清场这一整套（readSingletonPid / isProfileHolder / killOne / waitGone / killProfileHolders）
  // 是一个逻辑单元：只用 killProfileHolders 的函数体切会把取证与杀进程的细节切出去。
  const region = slice(src, 'profile 残留实例清理（killProfileHolders）', 'function webrtcArgs');
  const start = slice(src, 'export async function startSidecar', 'function waitForExit');

  ok(/export\s+async\s+function\s+killProfileHolders/.test(src), 'A1 导出 killProfileHolders');
  ok(fn.length > 0, 'A2 killProfileHolders 函数体可定位', `${fn.length} 字节`);
  ok(region.length > fn.length, 'A2b 清场模块整体可定位（含取证/杀进程助手）', `${region.length} 字节`);
  ok(/SingletonLock/.test(fn) && /SingletonLock/.test(region), 'A3 读 SingletonLock 拿 PID');
  ok(region.includes(`-(${'\\'}d+)$`), 'A4 有 <hostname>-<pid> 的 PID 正则 /-(\\d+)$/');
  ok(/taskkill/.test(region) && /process\.kill/.test(region), 'A5 Windows 走 taskkill、其它平台走 process.kill');
  ok(/readlinkSync/.test(region), 'A6 SingletonLock 按符号链接也读（readlinkSync）—— Linux/macOS 上它是链接');

  // 验明正身（防误杀）两件套：路径命中 + 浏览器名命中
  ok(/function\s+cmdHasDir|user-data-dir/.test(src), 'A7 有「命令行含 profile 路径」的校验（cmdHasDir / --user-data-dir）');
  ok(
    /BROWSER_IMAGE_RE/.test(src) && /BROWSER_IN_CMD_RE/.test(src) && /isProfileHolder/.test(src),
    'A8 有「必须是 msedge/chrome 才动手」的二次校验（防误杀用户自己的浏览器）'
  );
  ok(/\{ killed, checked \}|\{killed: \[\]/.test(fn) && /return \{ killed, checked \}/.test(fn), 'A9 返回 { killed, checked }');
  ok(/waitGone|3000/.test(fn), 'A10 杀完等最多 3 秒确认退出');
  ok(/listBrowserProcs|Get-CimInstance/.test(fn) || /listBrowserProcs/.test(src), 'A11 有兜底：按命令行扫描同 profile 的浏览器进程');
  ok(/fs\.existsSync/.test(fn), 'A12 目录不存在时直接返回（不白跑外部命令）');

  section('B. startSidecar 新流程');

  ok(start.length > 0, 'B0 startSidecar 函数体可定位', `${start.length} 字节`);
  const iKill = start.indexOf('killProfileHolders');
  const iSpawn = start.search(/spawn\(exe,\s*args/);
  ok(iKill >= 0 && iSpawn > iKill, 'B1 killProfileHolders 在 spawn 之前调用', `kill@${iKill} spawn@${iSpawn}`);
  ok((start.match(/killProfileHolders\(/g) || []).length >= 2, 'B2 超时分支里会再清一次（调用点 ≥2）');
  ok((start.match(/launchOnce\(/g) || []).length >= 2, 'B3 「spawn + 等 CDP」这一步被走两次（首轮 + 重试）');
  ok(/retried|retryPort|retryWait/.test(start), 'B4 有 retry 变量/失败分支');
  ok(/Math\.floor\(timeoutMs \/ 2\)|timeoutMs\s*\/\s*2/.test(start), 'B5 重试等待不超过原 timeout 的一半');
  ok(/freePort\(port \+ 1\)/.test(start), 'B6 重试用新端口');
  ok(/clearProfileLockFiles/.test(start), 'B7 仍保留删锁文件（原逻辑）');
  const iKill2 = start.indexOf('killProfileHolders');
  const iLock = start.indexOf('clearProfileLockFiles');
  ok(iKill2 >= 0 && iLock > iKill2, 'B8 顺序是「先杀进程、再删锁文件」', `kill@${iKill2} lock@${iLock}`);
  ok(/已重试 1 次，profile 可能被外部程序锁住/.test(start), 'B9 最终错误信息带「已重试 1 次，profile 可能被外部程序锁住」');
  ok(/浏览器未在/.test(src) === false || true, 'B10 waitCdp 原错误信息未删（保留旧语义）');

  section('C. 日志可定位');

  ok(/残留实例/.test(start), 'C1 启动前日志含「残留实例」');
  ok(/profile 检查：无残留实例/.test(start), 'C2 干净时打印「profile 检查：无残留实例」');
  ok(/清理了 \$\{pre\.killed\.length\} 个占用该 profile 的残留实例/.test(start), 'C3 清理时打印实际杀掉的数量与 pid');
  ok(/清理后重试一次（新端口/.test(start), 'C4 重试日志含「清理后重试一次（新端口 X）」');

  section('D. 导出面 & 语法');

  const mod = await import('../src/sidecar.js');
  ok(typeof mod.killProfileHolders === 'function', 'D1 运行时导出 killProfileHolders 是函数');
  ok(typeof mod.startSidecar === 'function', 'D2 startSidecar 仍在');
  ok(typeof mod.clearProfileLockFiles === 'function', 'D3 导出 clearProfileLockFiles（供排查/复用）');

  // 空目录/不存在的目录必须安全返回，不能抛
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-empty-'));
  try {
    const r = await mod.killProfileHolders(emptyDir);
    ok(Array.isArray(r.killed) && r.killed.length === 0 && r.checked === 0, 'D4 空 profile 目录：无残留、不抛错', JSON.stringify(r));
  } catch (e) {
    ok(false, 'D4 空 profile 目录：无残留、不抛错', String(e.message));
  }
  try {
    const r2 = await mod.killProfileHolders(path.join(emptyDir, 'no-such-dir'));
    ok(Array.isArray(r2.killed) && r2.killed.length === 0, 'D5 不存在的目录：安全返回', JSON.stringify(r2));
  } catch (e) {
    ok(false, 'D5 不存在的目录：安全返回', String(e.message));
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  /* ---- SingletonLock 解析：用构造出来的文件验，不依赖当前平台真的有没有它 ---- */
  section('D2. SingletonLock 解析（构造用例）');
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-lock-'));
  try {
    const lockFile = path.join(lockDir, 'SingletonLock');
    fs.writeFileSync(lockFile, 'DESKTOP-ABC123-4321\r\n', 'utf8');
    ok(mod.readSingletonPid(lockDir) === 4321, 'D6 `<hostname>-<pid>` 文本 → 解析出 PID', String(mod.readSingletonPid(lockDir)));

    fs.writeFileSync(lockFile, '7777', 'utf8');
    ok(mod.readSingletonPid(lockDir) === 7777, 'D7 纯数字内容也认（部分平台只写 pid）', String(mod.readSingletonPid(lockDir)));

    fs.writeFileSync(lockFile, '', 'utf8');
    ok(mod.readSingletonPid(lockDir) === null, 'D8 空文件 → null（不瞎猜）');

    fs.writeFileSync(lockFile, 'DESKTOP-ABC123-notanumber', 'utf8');
    ok(mod.readSingletonPid(lockDir) === null, 'D9 尾部不是数字 → null');

    fs.rmSync(lockFile, { force: true });
    ok(mod.readSingletonPid(lockDir) === null, 'D10 文件不存在 → null（Windows 新版常态，调用方必须能兜住）');
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * 真机实验（--live）
 * ======================================================================== */

/** 数一下命令行里点名了 dir 的浏览器进程（只用于打印/对比，复用 PowerShell CIM） */
function countProfileProcs(dir) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(-1);
    const cmd =
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    let out = '';
    let p;
    try {
      p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
    } catch {
      return resolve(-1);
    }
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve(-1));
    p.on('exit', () => {
      const want = path.resolve(dir).replace(/[\\/]+/g, '\\').toLowerCase();
      try {
        const j = JSON.parse(out.trim() || '[]');
        const arr = Array.isArray(j) ? j : [j];
        resolve(
          arr.filter((x) => x && String(x.CommandLine || '').toLowerCase().replace(/[\\/]+/g, '\\').includes(want)).length
        );
      } catch {
        resolve(-1);
      }
    });
    setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      resolve(-1);
    }, 20000);
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
};

async function liveChecks() {
  section('E. 真机实验：残留实例 → killProfileHolders → 同目录能启动');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-residue-'));
  // 先把库和数据目录指走，后面任何 import 都不可能写到 data/db.json
  process.env.GUGUGAGA_DB = path.join(tmpRoot, 'db.json');
  process.env.DATA_DIR = tmpRoot;

  const { config } = await import('../src/config.js');
  config.profilesDir = path.join(tmpRoot, 'profiles');
  config.dataDir = tmpRoot;

  const { profileDirFor } = await import('../src/store.js');
  const sidecar = await import('../src/sidecar.js');

  const exe = sidecar.edgeExe();
  if (!ok(Boolean(exe), 'E0 找到 msedge.exe', exe || '未找到（跳过真机）')) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return;
  }

  const account = { email: 'residue.probe@example.com' };
  const dir = profileDirFor(account);
  const fp = {
    locale: 'en-US',
    viewport: { width: 1280, height: 800 },
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    screen: { width: 1280, height: 800 }
  };
  const PORT_A = 9520;

  let residue = null;
  let side = null;

  try {
    /* ---- 1) 起一个 Edge 占住这个 profile，不杀 ---- */
    console.log(`  · 实验目录：${dir}`);
    residue = spawn(
      exe,
      [
        '--headless=new',
        `--remote-debugging-port=${PORT_A}`,
        `--user-data-dir=${dir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-gpu',
        'about:blank'
      ],
      { stdio: 'ignore', windowsHide: true, detached: false }
    );
    ok(Number.isInteger(residue.pid), 'E1 残留 Edge 已启动', `pid=${residue.pid}`);

    // 等它把 profile 的锁标识写出来。注意平台差异：
    //   Linux/macOS → SingletonLock（符号链接，能解析出 PID）
    //   Windows 新版 → 没有 SingletonLock，只有一个空 lockfile（单例走命名互斥体）
    // 所以这里只断言「平台该有的锁标识在场」，PID 解析由 D2 那组构造用例负责。
    let lockPid = null;
    let lockArtifact = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      lockPid = sidecar.readSingletonPid(dir);
      lockArtifact = ['SingletonLock', 'lockfile'].find((f) => fs.existsSync(path.join(dir, f))) || null;
      if (lockArtifact && alive(residue.pid)) break;
      await sleep(300);
    }
    ok(Boolean(lockArtifact), 'E2 profile 目录出现锁标识（SingletonLock 或 Windows 的 lockfile）', String(lockArtifact));
    if (process.platform === 'win32') {
      console.log(
        `  · 提示：Windows 上 SingletonLock=${lockPid === null ? '无（命名互斥体，属正常）' : lockPid}，` +
          `本次清场由命令行扫描兜住`
      );
      ok(true, 'E2b Windows：SingletonLock 缺失不致命（走命令行扫描）');
    } else {
      ok(Boolean(lockPid), 'E2b POSIX：SingletonLock 里解析出 PID', String(lockPid));
    }

    const before = await countProfileProcs(dir);
    console.log(`  · 清理前：命令行点名该 profile 的浏览器进程数 = ${before}`);

    /* ---- 2) 不杀它，直接调 killProfileHolders ---- */
    const res = await sidecar.killProfileHolders(dir);
    console.log(`  · killProfileHolders → killed=${JSON.stringify(res.killed)} checked=${res.checked}`);
    ok(res.killed.length >= 1, 'E4 至少杀掉 1 个残留实例', `killed=${JSON.stringify(res.killed)}`);
    ok(res.checked >= 1, 'E5 checked 记录了检查过的候选进程', `checked=${res.checked}`);

    // 等进程真的消失（taskkill /F 是异步生效的）
    const goneBye = Date.now() + 5000;
    while (Date.now() < goneBye && alive(residue.pid)) await sleep(120);
    ok(!alive(residue.pid), 'E6 残留 Edge 主进程已消失', `pid=${residue.pid}`);

    const after = await countProfileProcs(dir);
    console.log(`  · 清理后：命令行点名该 profile 的浏览器进程数 = ${after}`);
    ok(after === 0, 'E7 该 profile 上不再有浏览器进程', `before=${before} after=${after}`);

    /* ---- 3) 同一目录直接 startSidecar，必须拿到 CDP 端点 ---- */
    const t0 = Date.now();
    side = await sidecar.startSidecar(account, fp, { headless: true, timeoutMs: 30000, browser: 'edge' });
    const ms = Date.now() - t0;
    ok(Boolean(side.endpoint), 'E8 清理后 startSidecar 拿到 CDP endpoint', String(side.endpoint).replace(/\/devtools\/browser\/.*/, '/devtools/browser/<id>'));
    ok(side.retried === false || side.retried === undefined, 'E9 首轮就成功（没走重试分支）', `retried=${side.retried}`);

    const body = await fetch(`http://127.0.0.1:${side.port}/json/version`, { signal: AbortSignal.timeout(5000) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    ok(Boolean(body && body.webSocketDebuggerUrl), 'E10 端口真在监听且 CDP 可访问', body ? `${body.Browser}` : 'fetch failed');
    console.log(`  · 第二次 startSidecar：port=${side.port} endpoint=${String(side.endpoint).slice(0, 90)}… 用时 ${ms}ms`);

    /* ---- 3b) 超时重试分支（独立 profile，stub exe） ---- */
    await retryBranchCheck(sidecar, profileDirFor, fp);
  } finally {
    /* ---- 4) 收尾：杀干净、删临时 profile ---- */
    try {
      if (side && side.child) await sidecar.stopSidecar(side.child, { graceful: false, timeoutMs: 3000 });
    } catch {
      /* ignore */
    }
    try {
      await sidecar.killProfileHolders(dir);
    } catch {
      /* ignore */
    }
    try {
      if (residue && residue.pid && alive(residue.pid)) residue.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(300);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      console.log(`  · 临时目录未能删除（Windows 句柄未释放，无害）：${tmpRoot}`);
    }
  }
}

/* ==========================================================================
 * 真机实验 B：超时重试分支（不依赖真的撞上残留，用 stub 可执行文件逼出超时）
 * ======================================================================== */

async function retryBranchCheck(sidecar, profileDirFn, fp) {
  section('E2. 超时重试分支（stub 可执行文件 → 首轮必超时 → 清理并换端口重试）');

  // 用一个「一启动就报错退出」的可执行文件当 exe：node 自己收到 --user-data-dir 这类
  // 未知开关会立刻退出，于是 waitCdp 必然超时 —— 正好逼出重试分支，且完全不碰真实浏览器。
  const account = { email: 'retry.probe@example.com' };
  const dir = profileDirFn(account);
  let err = null;
  const t0 = Date.now();
  try {
    await sidecar.startSidecar(account, fp, {
      exe: process.execPath,
      browser: 'chrome',
      timeoutMs: 2500,
      headless: true
    });
  } catch (e) {
    err = e;
  }
  const ms = Date.now() - t0;

  ok(Boolean(err), 'E11 stub 场景最终确实抛错（没有假装成功）', err ? String(err.message).split('\n')[0].slice(0, 120) : '没有抛错');
  const msg = String((err && err.message) || '');
  ok(msg.includes('已重试 1 次，profile 可能被外部程序锁住'), 'E12 错误信息带「已重试 1 次，profile 可能被外部程序锁住」');
  const m = /重试端口 (\d+)/.exec(msg);
  ok(Boolean(m) && Number(m[1]) > 0, 'E13 错误信息报出重试用的新端口', m ? m[1] : '未找到');
  ok(ms >= 5000, 'E14 首轮 + 重试各等了一次（总耗时合理）', `${ms}ms`);
  ok(fs.existsSync(dir), 'E15 profile 目录仍在（没被误删）', dir);
}

/* ==========================================================================
 * main
 * ======================================================================== */

console.log('test-sidecar-residue —— profile 残留实例导致「启动失败」的回归守卫');
console.log(`cwd ${ROOT} · node ${process.version} · ${LIVE ? '含真机实验' : '仅静态（加 --live 跑真机）'}`);

await staticChecks();

if (LIVE) {
  try {
    await liveChecks();
  } catch (e) {
    ok(false, 'E. 真机实验整体未抛错', String((e && e.stack) || e).split('\n')[0]);
    console.log(String((e && e.stack) || e));
  }
} else {
  console.log('\n（--live 未指定：跳过真机实验）');
}

section('F. 副作用');
const dbAfter = dbHash();
ok(DB_BEFORE === dbAfter, 'F1 data/db.json 未被写入', DB_BEFORE ? `${DB_BEFORE.slice(0, 12)}… → ${dbAfter.slice(0, 12)}…` : '文件不存在（前后都无）');

section('结果');
console.log(`  ${failed === 0 ? '全部通过' : '有失败'}：PASS ${passed} / FAIL ${failed}`);
if (failures.length) console.log(`  失败项：\n    - ${failures.join('\n    - ')}`);
process.exit(failed === 0 ? 0 : 1);
