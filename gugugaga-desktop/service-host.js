'use strict';

/**
 * ServiceHost —— 把 gugugaga 的本地控制台（src/server.js）当子进程托管起来。
 *
 * 设计要点：
 * 1. 复用优先：先探 /api/health，已经有实例在跑就 attach，不再拉起第二个（避免 8787 抢端口）。
 * 2. Node 解析：优先系统 node；打包后没有系统 node 时用 Electron 自带的 Node
 *    （ELECTRON_RUN_AS_NODE=1 + process.execPath），不需要用户装 Node。
 * 3. 请求走主进程的 node:http（绕开渲染进程 file:// 的 CORS，也不把端口暴露给页面）。
 * 4. 日志走 SSE（/api/events），解析成事件抛给上层，同时落盘。
 */

const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const ENV_NODE = process.env.GUGU_NODE || '';

/** 默认 IPC 超时 */
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * 慢接口白名单：按路径给更长的超时。
 * /api/proxies/check 服务端每个账号要 12s，账号一多 8s 必炸。
 */
const SLOW_TIMEOUT_MS = 60000;
const SLOW_PATHS = ['/api/proxies/check', '/api/batch', '/api/accounts/import'];

/** 按路径解析超时；显式传入的 timeoutMs 优先 */
function resolveTimeout(pathname, timeoutMs) {
  const explicit = Number(timeoutMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const raw = String(pathname || '');
  const pure = raw.split('?')[0].split('#')[0];
  if (SLOW_PATHS.includes(pure)) return SLOW_TIMEOUT_MS;
  if (/^\/api\/accounts\/[^/]+\/proxy-check$/.test(pure)) return SLOW_TIMEOUT_MS;
  if (pure === '/api/shutdown') return 4000;
  return DEFAULT_TIMEOUT_MS;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 系统里有没有能直接跑的 node */
function probeSystemNode() {
  if (ENV_NODE) return Promise.resolve(ENV_NODE);
  return new Promise((resolve) => {
    execFile('node', ['-v'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (!err && /^v\d+/.test(String(stdout || '').trim())) resolve('node');
      else resolve('');
    });
  });
}

function readSettingsFile(appRoot) {
  for (const name of ['config/settings.json', 'config/settings.example.json']) {
    const p = path.join(appRoot, name);
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      /* ignore */
    }
  }
  return {};
}

class ServiceHost extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.appRoot   gugugaga 根目录（含 src/server.js）
   * @param {string} o.userData  Electron userData，用于日志
   * @param {number} [o.port]
   */
  constructor(o) {
    super();
    this.appRoot = o.appRoot;
    this.userData = o.userData;
    this.settings = readSettingsFile(o.appRoot);
    this.port = Number(process.env.PORT || o.port || this.settings.port || 8787);
    this.host = '127.0.0.1';
    this.child = null;
    this.state = 'stopped'; // stopped | starting | running | attached | stopping | error
    this.lastError = '';
    this.startedAt = 0;
    this.attachOnly = false;
    this._logStream = null;
    this._logTimer = null;
    this._logBuf = '';
    this._logFd = null;
    this._tail = [];
    this.sessionCookie = '';
    this.signingIn = null;
  }

  get baseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  status() {
    // owned: true = 这个进程是自己 spawn 的（可以关）；false = 接管别人的实例（只能断开）
    const owned = Boolean(this.child) || this.state === 'running';
    return {
      state: this.state,
      port: this.port,
      baseUrl: this.baseUrl,
      appRoot: this.appRoot,
      attached: this.attachOnly,
      owned,
      childPid: this.child ? this.child.pid : 0,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      lastError: this.lastError
    };
  }

  _setState(state, extra) {
    this.state = state;
    if (state === 'running' || state === 'attached') this.startedAt = Date.now();
    this.emit('state', { ...this.status(), ...(extra || {}) });
  }

  _line(text) {
    const clean = String(text).replace(/\u001b\[[0-9;]*m/g, '');
    const entry = { ts: Date.now(), line: clean, source: 'service' };
    // 内部按结构化记录存放，tail() 与 onLog 输出同构
    this._tail.push(entry);
    if (this._tail.length > 400) this._tail.shift();
    this.emit('log', entry);
    try {
      if (!this._logFd) {
        const dir = path.join(this.userData, 'logs');
        fs.mkdirSync(dir, { recursive: true });
        this._logFd = fs.openSync(path.join(dir, 'sidecar-service.log'), 'a');
      }
      fs.writeSync(this._logFd, `${new Date().toISOString()} ${clean}\n`);
    } catch {
      /* ignore */
    }
  }

  /** 历史日志尾部，返回 [{ts, line, source}]，与 'log' 事件（onLog）同构 */
  tail(n = 200) {
    return this._tail.slice(-n).map((it) =>
      typeof it === 'string' ? { ts: 0, line: it, source: 'service' } : { ts: it.ts, line: it.line, source: it.source }
    );
  }

  async ensureAdminSession() {
    if (this.sessionCookie) return;
    if (!this.signingIn) {
      const auth = readSettingsFile(this.appRoot).auth || {};
      const email = process.env.FOOGLE_ADMIN_EMAIL || auth.adminEmail || 'admin@foogle.local';
      const password = process.env.FOOGLE_ADMIN_PASSWORD || auth.adminPassword;
      if (!password) return;
      this.signingIn = this.sendRequest('POST', '/api/auth/login', { email, password })
        .then((result) => {
          if (result.status === 200) this.sessionCookie = result.sessionCookie || '';
        })
        .finally(() => { this.signingIn = null; });
    }
    await this.signingIn;
  }

  /** 一次 HTTP 请求；返回解析后的 JSON，失败抛错。timeoutMs 省略时按路径自动取 */
  async request(method, pathname, body, timeoutMs) {
    const protectedRequest = pathname !== '/api/health' && !pathname.startsWith('/api/auth/');
    if (protectedRequest) await this.ensureAdminSession();
    let response = await this.sendRequest(method, pathname, body, timeoutMs);
    if (protectedRequest && response.status === 401 && this.sessionCookie) {
      this.sessionCookie = '';
      await this.ensureAdminSession();
      response = await this.sendRequest(method, pathname, body, timeoutMs);
    }
    return { status: response.status, json: response.json };
  }

  sendRequest(method, pathname, body, timeoutMs) {
    const effective = resolveTimeout(pathname, timeoutMs);
    return new Promise((resolve, reject) => {
      const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          host: this.host,
          port: this.port,
          path: pathname,
          method,
          timeout: effective,
          headers: {
            accept: 'application/json',
            ...(this.sessionCookie ? { cookie: this.sessionCookie } : {}),
            ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            'x-sc-shutdown': '1'
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const sessionCookie = res.headers['set-cookie']?.find(value => value.startsWith('foogle_sid='))?.split(';', 1)[0];
            if (!text) return resolve({ status: res.statusCode, json: null });
            try {
              resolve({ status: res.statusCode, json: JSON.parse(text), sessionCookie });
            } catch {
              resolve({ status: res.statusCode, json: { raw: text } });
            }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(`请求超时 ${pathname}`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async health(timeoutMs = 1200) {
    try {
      const r = await this.request('GET', '/api/health', null, timeoutMs);
      if (r.status === 200 && r.json && r.json.ok) return r.json;
      return null;
    } catch {
      return null;
    }
  }

  /** 启动或接管 */
  async start() {
    if (this.state === 'running' || this.state === 'attached') return this.status();
    if (this.state === 'starting') return this.status();

    this._setState('starting');
    this.lastError = '';

    const alive = await this.health();
    if (alive) {
      this.attachOnly = true;
      this._line(`[desktop] 检测到已有实例在 ${this.baseUrl}，直接接管（不重复启动）`);
      this._setState('attached');
      this.subscribe();
      return this.status();
    }

    const entry = path.join(this.appRoot, 'src', 'server.js');
    if (!fs.existsSync(entry)) {
      this.lastError = `找不到 ${entry}，客户端需要在 gugugaga 仓库内运行`;
      this._setState('error');
      throw new Error(this.lastError);
    }

    const sysNode = await probeSystemNode();
    const useElectronNode = !sysNode;
    const exe = useElectronNode ? process.execPath : sysNode;
    const args = useElectronNode ? [entry] : [entry];

    this._line(`[desktop] 启动服务: ${exe} ${args.join(' ')} (cwd=${this.appRoot}, port=${this.port})`);

    this.child = spawn(exe, args, {
      cwd: this.appRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: String(this.port),
        HOST: this.host,
        ...(useElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {})
      }
    });
    this.attachOnly = false;

    const pipe = (stream, tag) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const line of parts) if (line.trim()) this._line(tag ? `${tag} ${line}` : line);
      });
    };
    pipe(this.child.stdout, '');
    pipe(this.child.stderr, '[err]');

    this.child.on('exit', (code, signal) => {
      const wasRunning = this.state === 'running';
      this.child = null;
      this._line(`[desktop] 服务进程退出 code=${code} signal=${signal || '-'}`);
      if (this.state !== 'stopping') {
        this.lastError = `服务进程意外退出 code=${code}`;
        this._setState('error');
      } else {
        this._setState('stopped');
      }
      void wasRunning;
    });

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const h = await this.health(1000);
      if (h) {
        this._setState('running');
        this.subscribe();
        this._line(`[desktop] 服务就绪 ${this.baseUrl}`);
        return this.status();
      }
      if (!this.child) break;
      await sleep(350);
    }

    this.lastError = this.lastError || '服务在 30 秒内没有就绪（看日志确认端口/依赖）';
    this._setState('error');
    throw new Error(this.lastError);
  }

  /** 订阅 /api/events(SSE) 把服务端日志转成事件 */
  async subscribe() {
    if (this._logStream) return;
    try {
      await this.ensureAdminSession();
    } catch (error) {
      this._line(`[desktop] 登录失败: ${error.message}`);
      return;
    }
    if (this._logStream || !this.sessionCookie) return;
    const req = http.request(
      { host: this.host, port: this.port, path: '/api/events', method: 'GET', headers: {
        accept: 'text/event-stream', cookie: this.sessionCookie
      } },
      (res) => {
        if (res.statusCode !== 200) {
          this._logStream = null;
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          this._logBuf += chunk;
          const blocks = this._logBuf.split('\n\n');
          this._logBuf = blocks.pop() || '';
          for (const block of blocks) {
            const line = block
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('\n');
            if (!line) continue;
            let evt = null;
            try {
              evt = JSON.parse(line);
            } catch {
              continue;
            }
            if (evt.type === 'log') {
              this._line(`[${evt.level || 'info'}] ${evt.text || ''}`);
            } else {
              this.emit('event', evt);
            }
          }
        });
        res.on('end', () => {
          this._logStream = null;
        });
      }
    );
    req.on('error', () => {
      this._logStream = null;
    });
    req.end();
    this._logStream = req;
    setTimeout(() => {
      if (this._logStream === req && this.state !== 'stopped') {
        this._logStream = null;
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        this.subscribe();
      }
    }, 15000).unref?.();
  }

  async stop({ graceful = true } = {}) {
    if (this.state === 'stopped') return this.status();
    const prevState = this.state;

    // 接管别人的实例（attachOnly 且从未 spawn 过）：只断开 SSE，绝不触碰那个进程
    const external = this.attachOnly === true && this.child === null;

    this._setState('stopping');

    // 两种来源都要先断订阅
    if (this._logStream) {
      try {
        this._logStream.destroy();
      } catch {
        /* ignore */
      }
      this._logStream = null;
    }

    if (external) {
      this._line('[desktop] 断开接管会话（不关停外部实例）');
      this.attachOnly = false;
      this._setState('stopped');
      return this.status();
    }

    if (graceful && (prevState !== 'error' || this.child)) {
      try {
        await this.request('POST', '/api/shutdown', {}, 4000);
        this._line('[desktop] 已请求优雅退出');
      } catch {
        /* ignore */
      }
      for (let i = 0; i < 20 && this.child; i++) await sleep(150);
    }

    if (this.child) {
      try {
        this.child.kill();
      } catch {
        /* ignore */
      }
      await sleep(200);
      if (this.child) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    this.child = null;
    this.attachOnly = false;
    this._setState('stopped');
    return this.status();
  }

  async restart() {
    await this.stop();
    await sleep(400);
    return this.start();
  }
}

module.exports = { ServiceHost, readSettingsFile, resolveTimeout };
