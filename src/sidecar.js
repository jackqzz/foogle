import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { profileDirFor } from './store.js';
import { logger } from './util/log.js';

/**
 * 可执行文件候选表，按浏览器分组。
 *
 * 分组而不是一条扁平列表的原因：以前 CANDIDATES 只有 Chrome，Edge 模式加进来的话
 * 两个浏览器的 exe 会挤在同一条链里，`chromeExe()` 有可能在 Chrome 缺失时把 msedge.exe
 * 当成 Chrome 起 —— 画像写 Chrome、真身是 Edge，比不做更糟。
 *
 * 保持向后兼容：`chromeExe()` 仍然存在（等价 browserExe('chrome')）。
 */
const BROWSER_PATHS = {
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome'
  ],
  // 本机实测：Edge 装在 Program Files (x86)，Program Files 下**没有** msedge.exe，
  // 所以两条都留着（不同机器/不同安装方式会有差异），顺序按「先 x86 再 x64」与本机一致。
  edge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/microsoft-edge'
  ],
  chromium: [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ]
};

/**
 * 找不到本组可执行文件时的后备组。
 *   chrome  ↔ chromium：同一套 Chromium 二进制，互顶是历史行为（老 CANDIDATES 就把
 *                         /usr/bin/chromium 摆在 Chrome 链尾）；
 *   edge    → chrome   ：按约定「找不到回退 chrome」，但浏览器层会拦下这种组合
 *                        （见 startSidecar() 里的校验），不会真的拿 Chrome 冒充 Edge。
 */
const FALLBACK = {
  chrome: ['chromium'],
  chromium: ['chrome'],
  edge: ['chrome']
};

/** 把各种写法收敛成三种 kind；'sidecar' / 'attach' 这类模式名一并当 chrome 处理。 */
function normalizeKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'edge' || k === 'msedge' || k === 'microsoft-edge') return 'edge';
  if (k === 'chromium') return 'chromium';
  return 'chrome';
}

/** 该路径是不是 msedge.exe / Microsoft Edge（Mac/Linux 版无扩展名） */
export function isEdgeExe(p) {
  return /msedge(\.exe)?$|Microsoft Edge$/i.test(String(p || ''));
}

/**
 * 按 kind 找可执行文件：先本组，再后备组（见 FALLBACK），都没有返回 null。
 * @param {'chrome'|'edge'|'chromium'} [kind]
 */
export function browserExe(kind = 'chrome') {
  const primary = normalizeKind(kind);
  const groups = [primary, ...(FALLBACK[primary] || [])];
  for (const g of groups) {
    for (const p of BROWSER_PATHS[g] || []) {
      if (p && fs.existsSync(p)) return p;
    }
  }
  return null;
}

/** 向后兼容：等价 browserExe('chrome')（找不到 Chrome 时仍会退到 chromium，与旧行为一致） */
export function chromeExe() {
  return browserExe('chrome');
}

/** 等价 browserExe('edge') */
export function edgeExe() {
  return browserExe('edge');
}

async function freePort(start = 9300, tries = 300) {
  for (let p = start; p < start + tries; p++) {
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => resolve(true)));
      s.listen(p, '127.0.0.1');
    });
    if (ok) return p;
  }
  throw new Error('9300-9600 没有可用端口');
}

async function waitCdp(port, timeoutMs = 35000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const j = await r.json();
        logger.dim(`  CDP 已就绪: ${j.Browser || ''}`.trim());
        return j.webSocketDebuggerUrl || `http://127.0.0.1:${port}`;
      }
    } catch (e) {
      lastErr = e.message;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`浏览器未在 ${timeoutMs}ms 内暴露 CDP 端点（端口 ${port}）${lastErr ? `: ${lastErr}` : ''}`);
}

/* ==========================================================================
 * profile 残留实例清理（killProfileHolders）
 * --------------------------------------------------------------------------
 * 真实故障：profile 目录上还挂着一个活着的浏览器时，新进程**不会**绑端口。
 * Chromium 的 singleton 逻辑是「同 user-data-dir 已有实例 → 把命令行/URL 转交给它，
 * 自己立刻退出 code=0」。于是我们这边看到的只是「子进程秒退」，而 waitCdp 一直等到
 * 35s 超时，报「未在 35000ms 内暴露 CDP 端点」—— 看起来像浏览器起不来，
 * 实际是「起得太顺利」：活儿被老实例接走了，而那个老实例根本没开 --remote-debugging-port。
 *
 * 删锁文件（DevToolsActivePort / SingletonLock / …）解决不了这件事：锁文件只是
 * singleton 的**判据**之一，进程本身还在，新进程照样转交。所以必须先杀进程再删锁。
 *
 * 平台差异（本机实测，别照抄资料）：
 *   Linux/macOS  → SingletonLock 是符号链接，内容/目标是 `<hostname>-<pid>`，能直接拿到 PID
 *   Win11 + Edge 158 → profile 目录里**没有** SingletonLock/SingletonSocket，只有一个空
 *     `lockfile`；进程单例走「命名互斥体 + 隐藏窗口」。所以 Windows 上真正干活的
 *     是下面的命令行扫描，SingletonLock 那条只是顺手（老版本 Windows / 手工复现用）。
 *
 * 安全边界（宁可少杀，不可误杀）：
 *   1) SingletonLock 里解析出的 PID，必须能证明「它是这个 profile 的浏览器」才动手：
 *      命令行里含该 profile 路径 → 铁证；或（PID 来自本目录的 SingletonLock 且镜像名是浏览器）
 *      → 也是足够强的证据。纯凭 PID 数字杀人是绝对不做的（PID 会被复用）。
 *   2) 兜底扫描只认「命令行里带 --user-data-dir=<本 profile>」的浏览器进程，
 *      不按镜像名一把抓（用户自己开的 Chrome/Edge 不能连坐）。
 * ======================================================================== */

/** 浏览器镜像名白名单（判「像不像浏览器」，不用于直接杀） */
const BROWSER_IMAGE_RE = /^(msedge|chrome|chromium|brave|vivaldi|thorium)(\.exe)?$/i;

/** 命令行里出现这些就算浏览器（POSIX 下 comm 只有 basename，windows 下是 msedge.exe） */
const BROWSER_IN_CMD_RE = /msedge|chrome|chromium|brave|vivaldi|thorium/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 跑一个外部命令并收 stdout。**失败一律不抛**（这些命令只用于取证/清场，
 * 它们不存在或超时都不该把启动流程打死）。
 */
function run(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    let p;
    try {
      p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
      return finish({ code: -1, out: '', err: String((e && e.message) || e) });
    }
    try {
      p.stdout.on('data', (d) => {
        out += d;
        if (out.length > 512 * 1024) out = out.slice(0, 512 * 1024);
      });
    } catch {
      /* ignore */
    }
    p.on('error', (e) => finish({ code: -1, out, err: String((e && e.message) || e) }));
    p.on('exit', (code) => finish({ code: code == null ? -1 : code, out, err: '' }));
    setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      finish({ code: -1, out, err: 'timeout' });
    }, Math.max(500, timeoutMs));
  });
}

/** 进程是否还活着（EPERM = 活着但不属于我们，也按活算；ESRCH = 已消失） */
function isAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

/**
 * 读 SingletonLock 里的 PID。
 *
 * 先说清楚它**不是**在所有平台都有（本机 Win11 + Edge 158 实测）：
 *   - macOS / Linux：SingletonLock 是**符号链接**，链接目标本身就是 `<hostname>-<pid>`
 *     （readFileSync 它只会失败，必须 readlink）
 *   - 老版本 Windows Chromium：普通文件，内容 `<hostname>-<pid>`（Windows 建符号链接要特权，
 *     所以走文件形态；这也是很多资料里「Windows 上内容形如 hostname-pid」的来源）
 *   - 新版本 Windows：进程单例改用**命名互斥体 + 隐藏窗口**，profile 目录里
 *     既没有 SingletonLock 也没有 SingletonSocket，只剩一个空的 lockfile。
 *     → 本函数返回 null，Windows 上的清场实际由 killProfileHolders 的**命令行扫描**兜住。
 *
 * 所以这里返回 null 是正常情况，不是错误；调用方必须有兜底路径。
 *
 * @returns {number|null}
 */
export function readSingletonPid(dir) {
  const p = path.join(dir, 'SingletonLock');
  let raw = '';
  try {
    raw = fs.readlinkSync(p); // 符号链接分支（Linux/macOS，或手建的 Windows 链接）
  } catch {
    /* 不是符号链接 → 走文件分支 */
  }
  if (!raw) {
    try {
      raw = fs.readFileSync(p, 'utf8');
    } catch {
      return null; // 不存在（Windows 新版常态）
    }
  }
  const s = String(raw || '').replace(/\u0000/g, '').trim();
  if (!s) return null;
  const m = /-(\d+)$/.exec(s) || /^(\d+)$/.exec(s);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : null;
}

/** 解析 `wmic /format:list` 的 KEY=VALUE 块（一个小进程一条，返回第一条非空对象） */
function parseWmicList(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k && !out[k]) out[k] = v;
  }
  return out;
}

/**
 * 查一个 PID 的镜像名与命令行。查不到返回 { ok:false }，调用方必须按「无法确认」处理，
 * 不能把「查不到」当「可以杀」。
 *
 * Windows 三级降级：wmic（最快）→ Get-CimInstance（Win11 24H2 起 wmic 开始被移除）
 * → tasklist（只剩镜像名，没有命令行，证据等级下降，见 isProfileHolder）。
 */
async function queryProcess(pid) {
  if (process.platform === 'win32') {
    const w = await run('wmic', ['process', 'where', `ProcessId=${pid}`, 'get', 'CommandLine,Name', '/format:list']);
    if (w.code === 0) {
      const kv = parseWmicList(w.out);
      if (kv.Name || kv.CommandLine) {
        return { ok: true, pid, name: kv.Name || '', cmd: kv.CommandLine || '', via: 'wmic' };
      }
    }
    const psCmd = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){[pscustomobject]@{Name=$p.Name;CommandLine=$p.CommandLine}|ConvertTo-Json -Compress}`;
    const ps = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], 12000);
    if (ps.code === 0 && ps.out.trim()) {
      try {
        const j = JSON.parse(ps.out.trim());
        if (j) return { ok: true, pid, name: j.Name || '', cmd: j.CommandLine || '', via: 'cim' };
      } catch {
        /* 落最后一级 */
      }
    }
    const tl = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    if (tl.code === 0 && tl.out.trim()) {
      const first = tl.out.trim().split(/\r?\n/)[0] || '';
      const m = /^"([^"]+)"/.exec(first);
      if (m) return { ok: true, pid, name: m[1], cmd: '', via: 'tasklist' };
    }
    return { ok: false, pid };
  }

  const ps = await run('ps', ['-o', 'pid=,comm=,args=', '-p', String(pid)]);
  if (ps.code === 0 && ps.out.trim()) {
    const line = ps.out.trim().split(/\r?\n/)[0];
    const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (m) return { ok: true, pid: Number(m[1]), name: path.basename(m[2]), cmd: m[3] || '', via: 'ps' };
  }
  return { ok: false, pid };
}

/** 路径比较用：统一分隔符 + 小写 + 去尾部分隔符（Windows 命令行里的分隔符其实可能是 / 或 \） */
function normPath(p) {
  return String(p || '')
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

/**
 * 命令行里是否**完整**点名了这个目录。
 *
 * 不能只用 includes()：`profiles\a@b.c` 是 `profiles\a@b.c2@x.com` 的前缀，
 * 用子串匹配会把隔壁 profile 的浏览器也判成本 profile 的（→ 误杀别人的窗口）。
 * 所以在命中位置后面要求「边界」：行尾 / 引号 / 空白 / 分隔符。
 */
function cmdHasDir(cmd, dir) {
  const want = normPath(dir);
  if (!want) return false;
  const hay = normPath(cmd);
  const esc = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let re;
  try {
    re = new RegExp(`${esc}(?=$|[\\s"'\\)])`);
  } catch {
    return hay.includes(want);
  }
  return re.test(hay);
}

/**
 * 这个进程是不是「占着 dir 这个 profile 的浏览器」。
 *
 * @param {{name?:string, cmd?:string}} info
 * @param {string} dir
 * @param {boolean} fromLock 该 PID 是否来自本目录 SingletonLock
 */
function isProfileHolder(info, dir, fromLock) {
  const cmd = String(info.cmd || '');
  const name = String(info.name || '');
  const looksBrowser = BROWSER_IMAGE_RE.test(name) || BROWSER_IN_CMD_RE.test(name) || BROWSER_IN_CMD_RE.test(cmd);
  if (!looksBrowser) return false; // 非浏览器进程，一律不碰（哪怕命令行里出现了这个路径）

  // 铁证：命令行点名了本 profile 目录
  if (cmdHasDir(cmd, dir)) return true;

  // 次级证据：PID 来自本目录的 SingletonLock（Chromium 只把「当前占着这个 profile 的
  // 那个进程」的 pid 写进去）+ 镜像名确实是浏览器 → 可杀。
  // 特意要求 fromLock：光凭「是个 msedge」就杀，会连坐用户自己开的窗口。
  if (fromLock && BROWSER_IMAGE_RE.test(name)) return true;

  return false;
}

/** 枚举所有浏览器进程（兜底扫描用，只按「命令行含本 profile」筛，不按镜像名一把抓） */
async function listBrowserProcs() {
  if (process.platform === 'win32') {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe' OR Name='chromium.exe'\" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const ps = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], 20000);
    if (ps.code === 0) {
      const raw = ps.out.trim();
      if (!raw) return [];
      try {
        const j = JSON.parse(raw);
        const arr = Array.isArray(j) ? j : [j];
        return arr
          .filter((x) => x && x.ProcessId)
          .map((x) => ({ pid: Number(x.ProcessId), name: x.Name || '', cmd: x.CommandLine || '' }));
      } catch {
        /* 落到 wmic */
      }
    }
    const w = await run(
      'wmic',
      ['process', 'where', "name='msedge.exe' or name='chrome.exe' or name='chromium.exe'", 'get', 'ProcessId,Name,CommandLine', '/format:csv'],
      20000
    );
    if (w.code !== 0) return [];
    const out = [];
    for (const line of String(w.out).split(/\r?\n/)) {
      const t = line.trim();
      if (!t || /^Node,/i.test(t)) continue;
      // CSV: Node,CommandLine,Name,ProcessId
      const cells = t.split(',');
      const pid = Number(cells[cells.length - 1]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      out.push({
        pid,
        name: cells[cells.length - 2] || '',
        cmd: cells.slice(1, cells.length - 2).join(',')
      });
    }
    return out;
  }

  const ps = await run('ps', ['-eo', 'pid=,comm=,args='], 12000);
  if (ps.code !== 0) return [];
  const out = [];
  for (const line of String(ps.out).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    if (!BROWSER_IN_CMD_RE.test(m[2]) && !BROWSER_IN_CMD_RE.test(m[3])) continue;
    out.push({ pid: Number(m[1]), name: path.basename(m[2]), cmd: m[3] || '' });
  }
  return out;
}

/** 杀一个进程（Windows 连子进程树；其它平台先杀进程组再杀本体）。
 *  返回值只是「命令没说失败」，是否真死由调用方的 waitGone() 确认。 */
async function killOne(pid) {
  if (process.platform === 'win32') {
    const r = await run('taskkill', ['/PID', String(pid), '/T', '/F'], 15000);
    // 0 = 杀掉了；128 = 进程本来就不存在（taskkill 的约定），也算达成目的
    return r.code === 0 || /not found|没有|不存在|No such/i.test(r.out);
  }
  try {
    process.kill(-pid, 'SIGKILL'); // sidecar 以独立进程组起，整组带走
    return true;
  } catch {
    /* 不是组长或组已空 → 杀本体 */
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch (e) {
    return e && e.code === 'ESRCH';
  }
}

/** 等这些 PID 全部消失，最多 ms 毫秒 */
async function waitGone(pids, ms = 3000) {
  const deadline = Date.now() + Math.max(0, ms);
  while (Date.now() < deadline) {
    if (!pids.some((p) => isAlive(p))) return true;
    await sleep(120);
  }
  return !pids.some((p) => isAlive(p));
}

/** 删掉这个 profile 的锁文件（原逻辑，保留；现在只作为「杀进程之后」的收尾） */
export function clearProfileLockFiles(dir) {
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']) {
    try {
      fs.rmSync(path.join(dir, f), { force: true, recursive: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 杀掉占着这个 profile 目录的浏览器实例。
 *
 * 必须**在 spawn 之前**调用：只删锁文件不杀进程的话，新起的浏览器会把命令行转交给老实例
 * 然后自己 exit 0，端口永远不绑 → waitCdp 白等满 timeout。
 *
 * @param {string} dir profile 目录（user-data-dir）
 * @returns {Promise<{killed:number[], checked:number}>}
 *   killed  真正杀掉并确认消失的 PID
 *   checked 检查过的候选进程数（含 SingletonLock 那一个 + 扫描命中的）
 */
export async function killProfileHolders(dir) {
  const target = path.resolve(String(dir || ''));
  if (!target) return { killed: [], checked: 0 };
  try {
    if (!fs.existsSync(target)) return { killed: [], checked: 0 };
  } catch {
    return { killed: [], checked: 0 };
  }

  const killed = [];
  const seen = new Set();
  let checked = 0;

  /**
   * 处置一个候选 PID。
   * @param {number} pid
   * @param {boolean} fromLock 该 PID 是否来自本目录的 SingletonLock（证据更强）
   * @param {{name?:string, cmd?:string}|null} known 已知的进程信息（来自扫描时那次 CIM 调用），
   *        有就不用再查一遍 —— 查一次 PowerShell 要 ~0.6s，8 个子进程就是 5s 白等。
   */
  const consider = async (pid, fromLock, known = null) => {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid)) return;
    checked++;
    if (!isAlive(pid)) {
      seen.add(pid);
      return;
    }
    // 扫描已经把命令行拿到了 → 直接用，省一次外部命令
    const info = known && (known.name || known.cmd) ? { ok: true, pid, name: known.name || '', cmd: known.cmd || '' } : await queryProcess(pid);
    if (!info.ok) {
      logger.dim(`  残留清理：pid=${pid} 查不到进程信息，跳过（不盲杀）`);
      seen.add(pid);
      return;
    }
    if (!isProfileHolder(info, target, fromLock)) {
      logger.dim(`  残留清理：pid=${pid} ${info.name} 不是该 profile 的浏览器（命令行未命中 profile），跳过`);
      seen.add(pid);
      return;
    }
    seen.add(pid);
    logger.dim(`  残留清理：杀掉 pid=${pid} ${info.name}（来源=${fromLock ? 'SingletonLock' : '命令行扫描'}）`);
    await killOne(pid);
    if (await waitGone([pid], 3000)) killed.push(pid);
    else logger.warn(`  残留清理：pid=${pid} 3s 内未退出`);
  };

  // 1) 有 SingletonLock 的平台（Linux/macOS，以及老版 Windows）先按锁里那个 PID 下手
  const lockPid = readSingletonPid(target);
  if (lockPid) await consider(lockPid, true);

  // 2) 兜底（也是 Windows 新版的主路径：那边没有 SingletonLock 文件，进程单例走命名互斥体）：
  //    命令行里点名了本 profile 的浏览器进程全清掉 —— 主进程之外，还有残留的
  //    renderer/gpu/utility 子进程和 crashpad handler，它们同样握着一部分文件句柄。
  const procs = await listBrowserProcs();
  for (const p of procs) {
    if (!p.pid) continue;
    if (!cmdHasDir(String(p.cmd || ''), target)) continue;
    await consider(p.pid, false, p);
  }

  // 3) 杀完落定：进程没了锁文件才是过期的，交给调用方删（这里只做一次短暂等待，
  //    避免「刚 taskkill 完文件句柄还没释放」导致后面 spawn 又撞上 singleton）
  if (killed.length) await sleep(200);
  return { killed, checked };
}

/**
 * WebRTC 出口 IP 治理（浏览器层）。
 *
 * 有代理时用 disable_non_proxied_udp（Chrome 88+）：非代理 UDP（含打向 STUN 的那部分）
 * 一律不发，STUN 拿不到真实出口 IP，srflx 候选直接不产生；host 候选仍在，只是被 mDNS
 * 混淆成 <uuid>.local，所以网页语音/视频会议这类业务不会整个死掉（远端连通靠 TURN/TCP）。
 *
 * 直连（opts.proxyServer 为空）必须降级成 default_public_interface_only，不能照抄
 * disable_non_proxied_udp：没有代理可走的情况下禁用非代理 UDP，会让正常 WebRTC 业务
 * 直接连不上，等于拿可用性换指纹。降级后仍只暴露默认公网接口、不暴露多网卡内网地址，
 * 真实出口 IP 由页面层（stealth.js）改写 SDP / candidate / getStats 兜住。
 *
 * 关于 --webrtc-ip-handling-policy：本机 Chrome 157 实测这个 WebRTC 层开关比
 * --force-webrtc-ip-handling-policy 更狠——带上 disable_non_proxied_udp 时连 host 候选
 * 都不再产生（icecandidate 数量 1 → 0，三次重复一致），WebRTC 等于被整体禁用，
 * 是比泄露更好认的判头。所以默认只发 force 开关；确实要「彻底禁 WebRTC」时才用
 * SC_WEBRTC_LEGACY_POLICY=1 或 opts.webrtcLegacyPolicy=true 把它加回来。
 *
 * 注意：不要加 --disable-features=WebRtcHideLocalIpsWithMdns。mDNS 混淆（host 候选显示成
 * <uuid>.local）是原生隐私能力，关掉它等于把内网地址又交回去。
 */
function webrtcArgs(proxyServer, opts = {}) {
  const policy = proxyServer ? 'disable_non_proxied_udp' : 'default_public_interface_only';
  const args = [`--force-webrtc-ip-handling-policy=${policy}`];
  const legacy = opts.legacy === true || process.env.SC_WEBRTC_LEGACY_POLICY === '1';
  if (legacy) args.push(`--webrtc-ip-handling-policy=${policy}`);
  return args;
}

/**
 * 真实启动参数与「手动复现命令」共用这一份，避免两边漂移。
 *
 * Edge 与 Chrome 的启动参数基本通用（同一套 Chromium 开关），少数 Edge 私有开关由它自己
 * 解析，Chrome 遇到未知开关只是忽略，不会启动失败 —— 所以这份参数表两个浏览器共用，
 * 不为 edge 单开一套。
 */
function buildSidecarArgs(fp, opts) {
  const idx = opts.index ?? 0;
  const args = [
    `--user-data-dir=${opts.dir}`,
    `--remote-debugging-port=${opts.port}`,
    '--remote-allow-origins=*',
    `--lang=${fp.locale}`,
    '--no-first-run',
    '--no-default-browser-check',
    // 禁止加载任何扩展，也不会弹「是否添加扩展」的提示条。
    // 指纹一致性说明：navigator.plugins 已由 stealth.js 伪造（init script 里写死 plug 列表），
    // 真实扩展列表本来就不参与那套指纹，所以禁扩展不会让「plugins 说有/扩展数为 0」自相矛盾。
    // 第二个只管后台组件扩展（Chrome 自带的 component extension），不触碰默认应用列表 ——
    // 刻意**不加** --disable-default-apps：那会改默认 app 列表，反而可能造成指纹差异。
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    // Edge 私有开关：关掉购物助手（侧栏/地址栏里的比价推荐）。
    // Chrome 不认识这个开关，按「未知开关忽略」处理，无害。
    '--no-edge-shopping-assistant',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,OptimizationHints',
    '--password-store=basic',
    '--use-mock-keychain',
    '--no-service-autorun',
    `--window-size=${fp.viewport.width},${fp.viewport.height}`,
    `--window-position=${40 + (idx % 6) * 48},${24 + (idx % 6) * 36}`
  ];
  args.push(...webrtcArgs(opts.proxyServer, { legacy: opts.webrtcLegacyPolicy === true }));
  if (opts.proxyServer) args.push(`--proxy-server=${opts.proxyServer}`);
  if (opts.headless) args.push('--headless=new');
  args.push(opts.startUrl || 'about:blank');
  return args;
}

/**
 * sidecar 模式：用真实 chrome.exe / msedge.exe 起一个独立 profile 的窗口，只加 --remote-debugging-port，
 * 不带 --enable-automation、不带 --remote-debugging-pipe，信噪比明显低于 Playwright 自启。
 *
 * @param {{browser?: 'chrome'|'edge'}} [opts] browser 决定用哪个 exe，默认 chrome
 */
export async function startSidecar(account, fp, opts = {}) {
  const browser = normalizeKind(opts.browser || 'chrome');
  const exe = opts.exe || browserExe(browser);
  if (!exe) {
    throw new Error(
      browser === 'edge'
        ? '找不到 msedge.exe：请安装 Microsoft Edge，或把 browserMode 切回 sidecar / chrome'
        : '找不到 chrome.exe：请安装 Chrome，或把 browserMode 切到 chromium'
    );
  }
  // 画像与真身必须同一个浏览器：要求 edge 却只摸到 chrome.exe（browserExe 的兜底路径）时
  // 直接失败，不拿 Chrome 冒充 Edge —— UA 里的 Edg/ 与真实内核不一致是最好认的判头。
  if (browser === 'edge' && !isEdgeExe(exe)) {
    throw new Error(`Edge 模式要求 msedge.exe，实际解析到 ${exe}；请安装 Microsoft Edge 或改用 chrome 模式`);
  }
  const launchedEdge = isEdgeExe(exe);

  const dir = profileDirFor(account);
  const email = (account && (account.email || account.id)) || 'unknown';
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 35000;
  const label = launchedEdge ? 'Edge' : 'Chrome';

  /* ---- 1) 清场：先杀还活着的残留实例 --------------------------------------
   * 顺序不能反。只删锁文件（旧实现）时老进程仍在跑，新进程会走 Chromium 的 singleton
   * 转交逻辑：把命令行交给老实例、自己 exit 0，端口一个都没绑 → waitCdp 白等满 35s。
   * 所以必须「先杀进程，再删锁」，锁文件才有意义（它只是判据，不是原因）。 */
  let pre = { killed: [], checked: 0 };
  try {
    pre = await killProfileHolders(dir);
  } catch (e) {
    logger.warn(`[${email}] 残留实例检查失败（继续启动）: ${String((e && e.message) || e).slice(0, 160)}`);
  }
  if (pre.killed.length) {
    logger.warn(`[${email}] 清理了 ${pre.killed.length} 个占用该 profile 的残留实例: pid=${pre.killed.join(',')}`);
  } else {
    logger.dim(`[${email}] profile 检查：无残留实例`);
  }

  /* ---- 2) 删锁文件（原逻辑保留，现在退化成「杀进程之后的收尾」） ---- */
  clearProfileLockFiles(dir);

  /** 一次「spawn + 等 CDP」；失败时把子进程收掉再抛 */
  const launchOnce = async (port, waitMs, tag = '') => {
    const args = buildSidecarArgs(fp, {
      dir,
      port,
      index: opts.index ?? 0,
      proxyServer: opts.proxyServer || null,
      headless: !!opts.headless,
      startUrl: opts.startUrl,
      webrtcLegacyPolicy: opts.webrtcLegacyPolicy === true
    });
    logger.info(
      `[${email}] 启动真实 ${label}${tag}: port=${port} profile=${path.basename(dir)} exe=${path.basename(exe)}`
    );
    const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false, detached: false });
    child.on('exit', (code) => logger.dim(`  sidecar ${launchedEdge ? 'edge' : 'chrome'} 退出 code=${code}`));
    let endpoint;
    try {
      endpoint = await waitCdp(port, waitMs);
    } catch (e) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      throw e;
    }
    return { child, port, endpoint, exe, args, browser: launchedEdge ? 'edge' : 'chrome', retried: false };
  };

  /* ---- 3) 首轮启动 + 4) 等 CDP ---- */
  const port = opts.port || (await freePort());
  try {
    return await launchOnce(port, timeoutMs);
  } catch (e1) {
    /* ---- 5) 超时分支：再清一次场，换新端口重试一次（不超过原 timeout 的一半） ----
     * 典型触发就是本 bug：首轮被残留实例接走命令行、stub exit 0，端口没绑。
     * 重试前必须再杀一次 —— 那次 stub 退出可能刚把 SingletonLock 又写回去。 */
    const firstMsg = String((e1 && e1.message) || e1).split('\n')[0].slice(0, 160);
    logger.warn(`[${email}] 首轮未拿到 CDP（${firstMsg}）`);
    let again = { killed: [], checked: 0 };
    try {
      again = await killProfileHolders(dir);
    } catch (e) {
      logger.warn(`[${email}] 重试前清理失败（继续重试）: ${String((e && e.message) || e).slice(0, 160)}`);
    }
    let retryPort = port;
    try {
      retryPort = await freePort(port + 1);
    } catch {
      retryPort = port + 1;
    }
    if (again.killed.length) {
      logger.warn(
        `[${email}] CDP 未就绪，检测到残留实例，清理后重试一次（新端口 ${retryPort}，pid=${again.killed.join(',')}）`
      );
    } else {
      logger.warn(`[${email}] CDP 未就绪，清理后重试一次（新端口 ${retryPort}，未发现残留实例）`);
    }
    clearProfileLockFiles(dir);
    const retryWait = Math.max(5000, Math.floor(timeoutMs / 2));
    try {
      const r = await launchOnce(retryPort, retryWait, '（重试）');
      return { ...r, retried: true, preKilled: pre.killed };
    } catch (e2) {
      const secondMsg = String((e2 && e2.message) || e2).split('\n')[0].slice(0, 200);
      throw new Error(
        `浏览器启动失败：${path.basename(dir)} 的 profile 在 ${timeoutMs}ms 内未暴露 CDP 端点（端口 ${port}），` +
          `已重试 1 次，profile 可能被外部程序锁住（重试端口 ${retryPort}）：${secondMsg}`
      );
    }
  }
}

/** 等子进程 exit，返回是否在 ms 内退出（已经退过的直接 true）。 */
function waitForExit(proc, ms) {
  if (!proc) return Promise.resolve(true);
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const onExit = () => {
      if (timer) clearTimeout(timer);
      resolve(true);
    };
    proc.once('exit', onExit);
    timer = setTimeout(() => {
      try {
        proc.removeListener('exit', onExit);
      } catch {
        /* ignore */
      }
      resolve(false);
    }, Math.max(0, ms));
  });
}

/**
 * Windows 上不带 /F 的 taskkill 走的是 WM_CLOSE：浏览器收到窗口关闭消息，会走正常退出流程
 * （关 WebContents → 刷 Session Storage / Cookies → 写 Preferences），这才是「优雅」。
 * 带 /F 就是 TerminateProcess，跟 proc.kill() 一样是硬杀。
 */
function taskkillGraceful(pid) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      const tk = spawn('taskkill', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      tk.on('exit', (code) => finish(code === 0));
      tk.on('error', () => finish(false));
      setTimeout(() => finish(false), 4000);
    } catch {
      finish(false);
    }
  });
}

/**
 * 关闭 sidecar 进程 —— 默认走优雅路径。
 *
 * 为什么不能直接 `proc.kill()`（旧实现，就是登录态丢盘的一半原因）：
 * Windows 上 `child.kill()` 默认是 TerminateProcess，**没有善后**。Chrome/Edge 的
 * Cookies 数据库是批量落盘的，被强杀时内存里那一批（尤其是刚 addCookies 的项、
 * 未过期的 session cookie）来不及写进 user-data-dir/Cookies → 登录态直接丢。
 *
 * 关闭阶梯（graceful=true）：
 *   0) 先等自然退出：调用方一般已经用 CDP Browser.close 让浏览器自己关了，别抢
 *   1) Windows → `taskkill /PID x`（WM_CLOSE）；其它平台 → SIGTERM
 *   2) 仍不退才 SIGKILL（走到这里 cookie 确实救不回来了）
 *
 * @param {import('node:child_process').ChildProcess|null} proc
 * @param {{graceful?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<boolean>} 是否在没走到 SIGKILL 的情况下退出
 */
export async function stopSidecar(proc, { graceful = true, timeoutMs = 8000 } = {}) {
  if (!proc) return true;
  const budget = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 8000;
  if (proc.exitCode !== null || proc.signalCode !== null) return true;

  if (graceful !== true) {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await waitForExit(proc, Math.min(2000, budget));
    return false;
  }

  const t0 = Date.now();

  // 0) 自然退出窗口：CDP Browser.close 已经在路上，先让它自己体面地退
  if (await waitForExit(proc, Math.min(1500, budget))) {
    logger.dim(`  sidecar 已自行退出（等待 ${Date.now() - t0}ms）`);
    return true;
  }

  // 1) 发出优雅关闭请求
  if (process.platform === 'win32' && proc.pid) {
    const sent = await taskkillGraceful(proc.pid);
    logger.dim(`  sidecar 发送 WM_CLOSE（taskkill /PID ${proc.pid}）= ${sent ? 'ok' : 'fail'}`);
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const left = Math.max(0, budget - (Date.now() - t0));
  if (await waitForExit(proc, left)) {
    logger.dim(`  sidecar 优雅退出（等待 ${Date.now() - t0}ms）`);
    return true;
  }

  // 2) 超时强杀
  logger.warn(`  sidecar ${budget}ms 内未退出，强制 SIGKILL（该路径 cookie 可能来不及落盘）`);
  try {
    proc.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  await waitForExit(proc, 2000);
  return false;
}

/** 供 UI/CLI 复现"我手动起一个能被接管的 Chrome/Edge"的命令：与 startSidecar() 共用同一份参数，不另写一份 */
export function sidecarCommand(account, fp, opts = {}) {
  const browser = normalizeKind(opts.browser || 'chrome');
  const exe = browserExe(browser) || (browser === 'edge' ? 'msedge.exe' : 'chrome.exe');
  const args = buildSidecarArgs(fp, {
    dir: profileDirFor(account),
    port: opts.port || 9222,
    index: opts.index ?? 0,
    proxyServer: opts.proxyServer || null,
    headless: !!opts.headless,
    startUrl: opts.startUrl,
    webrtcLegacyPolicy: opts.webrtcLegacyPolicy === true
  });
  const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
  return `"${exe}" ${quoted}`;
}

/** 导出仅用于自检/文档：验证代理与直连两种策略的取值 */
export { webrtcArgs };
