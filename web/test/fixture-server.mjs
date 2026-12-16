import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fixtureCredentials } from './fixtures/system-users.mjs';

const repoDir = fileURLToPath(new URL('../../', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const host = '127.0.0.1';
export { fixtureCredentials, channelCredentials } from './fixtures/system-users.mjs';

async function loginFixture(baseUrl, credentials) {
  const response = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials)
  });
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!response.ok || !cookie) throw new Error('Fixture login failed: HTTP ' + response.status);
  const { user } = await response.json();
  const request = (route, options = {}) => {
    const headers = new Headers(options.headers);
    headers.set('cookie', cookie);
    return fetch(baseUrl + route, { ...options, headers });
  };
  return { user, request };
}

export async function startFixtureServer({ distDir, extraCompletedJobs = 0, demo = false, port = 0, autoImport = false, activeQr = false } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Fixture port must be an integer from 0 to 65535');
  const rootDir = await mkdtemp(path.join(tmpdir(), 'foogle-web-'));
  let child;
  let exited;
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      if (child) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      }
      await rm(rootDir, { recursive: true, force: true });
    })();
    return stopping;
  };

  try {
    const targetFixtures = path.join(rootDir, 'web/test/fixtures');
    const configDir = path.join(rootDir, 'config');
    const distTarget = path.join(rootDir, 'web/dist');
    const preparation = await Promise.allSettled([
      cp(path.join(repoDir, 'src'), path.join(rootDir, 'src'), { recursive: true }),
      cp(path.join(repoDir, 'public'), path.join(rootDir, 'public'), { recursive: true }),
      cp(fixturesDir, targetFixtures, { recursive: true }),
      mkdir(configDir),
      writeFile(path.join(rootDir, 'package.json'), '{"type":"module"}\n')
    ]);
    const failure = preparation.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (distDir) {
      await cp(distDir, distTarget, { recursive: true });
    } else {
      await mkdir(path.join(distTarget, 'assets'), { recursive: true });
      await Promise.all([
        writeFile(path.join(distTarget, 'index.html'), '<!doctype html><html><body><div data-foogle-fixture></div><script type="module" src="/assets/fixture.js"></script></body></html>\n'),
        writeFile(path.join(distTarget, 'assets/fixture.js'), 'document.documentElement.dataset.fixtureLoaded = "true";\n')
      ]);
    }
    const settings = {
      auth: {
        adminEmail: fixtureCredentials.email, adminPassword: fixtureCredentials.password,
        password: 'fixture-retired-basic-password'
      },
      autoProbe: { enabled: false },
      autoPush: { enabled: false },
      autoAssign: { enabled: false },
      autoImport: { enabled: autoImport },
      browserMode: 'roxy',
      proxy: { maxAccountsPerProxy: 1 },
      proxyCheckTimeoutMs: 500,
      proxyCheckUrl: 'http://127.0.0.1:1/ip',
      sms: { baseUrl: 'http://127.0.0.1:1/sms' },
      warmup: { enabled: false }
    };
    if (demo) {
      const indexPath = path.join(distTarget, 'index.html');
      const html = await readFile(indexPath, 'utf8');
      await writeFile(indexPath, html.replace(/<html(?=[\s>])/i, '$& data-foogle-demo="true"'));
      Object.assign(settings, {
        maxConcurrentInstances: 6,
        attachEndpoint: '',
        login: { signInUrl: 'http://127.0.0.1:1/login' },
        family: { inviteUrl: 'http://127.0.0.1:1/family/invite', detailsUrl: 'http://127.0.0.1:1/family/details' },
        payments: { settingsUrl: 'http://127.0.0.1:1/payments' },
        autoImport: { enabled: true, scope: 'children' },
        push: { targets: {
          matrixrouter: { baseUrl: 'http://127.0.0.1:1/matrixrouter', token: 'demo-admin-placeholder' },
          bykey: { name: 'ByKey', type: 'agyopen', baseUrl: 'http://127.0.0.1:1/bykey', enabled: false }
        } },
        warmup: { enabled: false, visits: [] }
      });
    }
    await writeFile(path.join(configDir, 'settings.json'), JSON.stringify(settings));

    child = spawn(process.execPath, [path.join(targetFixtures, demo ? 'serve-demo.mjs' : 'serve.mjs')], {
      cwd: rootDir,
      env: {
        HOST: host, PORT: String(port), SC_SCREEN: '1440x900', FOOGLE_FIXTURE_DONE_JOBS: String(extraCompletedJobs),
        FOOGLE_FIXTURE_PAUSE_JOBS: autoImport ? '1' : '0',
        FOOGLE_FIXTURE_ACTIVE_QR: activeQr ? '1' : '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    exited = new Promise((resolve) => child.once('close', resolve));
    let output = '';
    let timer;
    const boundPort = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture server did not start.\n${output}`)), 10_000);
      const capture = (chunk) => { output = (output + chunk).slice(-5000); };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        capture(chunk);
        const match = /Foogle 控制台: http:\/\/127\.0\.0\.1:([1-9]\d*)\r?\n/.exec(output);
        if (match) resolve(Number(match[1]));
      });
      child.stderr.on('data', capture);
      child.once('error', reject);
      void exited.then((code) => reject(new Error(`Fixture server exited (${code}).\n${output}`)));
      timer.unref();
    }).finally(() => clearTimeout(timer));

    const baseUrl = `http://${host}:${boundPort}`;
    const login = credentials => loginFixture(baseUrl, credentials);
    const { user, request } = await login(fixtureCredentials);
    return { rootDir, port: boundPort, baseUrl, user, login, request, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    build: { type: 'boolean', default: false },
    demo: { type: 'boolean', default: false },
    port: { type: 'string', default: '0' }
  } });
  const distDir = values.build ? path.join(repoDir, 'web/dist') : undefined;
  const fixture = await startFixtureServer({ distDir, demo: values.demo, port: Number(values.port) });
  console.log(fixture.baseUrl);
  process.once('SIGINT', fixture.stop);
  process.once('SIGTERM', fixture.stop);
}
