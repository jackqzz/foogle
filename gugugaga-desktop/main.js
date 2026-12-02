'use strict';

const { app, BrowserWindow, Menu, Tray, ipcMain, shell, dialog, globalShortcut, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { ServiceHost } = require('./service-host');

const IS_DEV = process.argv.includes('--dev');
const IS_SMOKE = process.argv.includes('--smoke');

// dev 用仓库根；打包后 extraResources 里放了一份 app-runtime
const APP_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app-runtime')
  : path.resolve(__dirname, '..');

const ICON = path.join(__dirname, 'build', 'icon.png');
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'desktop-settings.json');

const DEFAULT_SETTINGS = {
  openAtLogin: false,
  closeToTray: true,
  hotkey: 'Control+Alt+G',
  zoom: 1,
  lastPage: 'overview'
};

let win = null;
let tray = null;
let host = null;
let quitting = false;
let desktopSettings = { ...DEFAULT_SETTINGS };
const recent = [];

/* ------------------------------- 设置 ------------------------------- */
function loadSettings() {
  try {
    const raw = fs.readFileSync(SETTINGS_FILE(), 'utf8');
    desktopSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    desktopSettings = { ...DEFAULT_SETTINGS };
  }
  return desktopSettings;
}

function saveSettings(patch = {}) {
  desktopSettings = { ...desktopSettings, ...patch };
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(desktopSettings, null, 2));
  } catch {
    /* ignore */
  }
  if ('openAtLogin' in patch) applyLoginItem();
  if ('hotkey' in patch) registerHotkey();
  return desktopSettings;
}

function applyLoginItem() {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(desktopSettings.openAtLogin),
      path: process.execPath,
      args: app.isPackaged ? [] : [path.resolve(__dirname)]
    });
  } catch {
    /* ignore */
  }
}

function registerHotkey() {
  try {
    globalShortcut.unregisterAll();
    const key = desktopSettings.hotkey;
    if (key) {
      globalShortcut.register(key, () => {
        if (!win) return;
        if (win.isVisible() && win.isFocused()) win.hide();
        else {
          win.show();
          win.focus();
        }
      });
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 日志桥 ------------------------------ */
function pushLog(entry) {
  recent.push(entry);
  if (recent.length > 600) recent.shift();
  if (win && !win.isDestroyed()) win.webContents.send('desk:log', entry);
}

/* ------------------------------ 主窗口 ------------------------------ */
function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1080,
    minHeight: 660,
    show: false,
    backgroundColor: '#0b0f16',
    title: 'Foogle 指纹浏览器',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
      spellcheck: false
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { page: desktopSettings.lastPage || 'overview' } });

  win.once('ready-to-show', () => {
    win.show();
    win.webContents.setZoomFactor(Number(desktopSettings.zoom) || 1);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, url) => {
    const own = url.startsWith('file://');
    if (!own) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.on('close', (e) => {
    if (!quitting && desktopSettings.closeToTray) {
      e.preventDefault();
      win.hide();
      pushLog({ ts: Date.now(), source: 'desktop', line: '窗口已隐藏到托盘（关窗不退出）' });
    }
  });

  win.on('closed', () => {
    win = null;
  });

  if (IS_DEV) win.webContents.openDevTools({ mode: 'detach' });
}

function showWindow(page) {
  if (!win) createWindow();
  if (page) win.webContents.send('desk:goto', page);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/* ------------------------------- 托盘 ------------------------------- */
function trayIcon() {
  const p = fs.existsSync(ICON) ? ICON : null;
  if (!p) return nativeImage.createEmpty();
  const img = nativeImage.createFromPath(p);
  return img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 16, height: 16 });
}

function buildTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('Foogle 指纹浏览器');
  refreshTrayMenu();
  tray.on('click', () => {
    if (!win) return createWindow();
    if (win.isVisible()) win.hide();
    else showWindow();
  });
  tray.on('double-click', () => showWindow());
}

function refreshTrayMenu() {
  if (!tray) return;
  const st = host ? host.status() : { state: 'stopped', baseUrl: 'http://127.0.0.1:8787' };
  const label = {
    running: `● 服务运行中 :${st.port}`,
    attached: `● 已接管已有实例 :${st.port}`,
    starting: '◐ 服务启动中…',
    stopping: '◐ 服务停止中…',
    error: '✕ 服务异常',
    stopped: '○ 服务未启动'
  }[st.state] || st.state;

  tray.setToolTip(`Foogle 指纹浏览器 · ${label}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label, enabled: false },
      { type: 'separator' },
      { label: '显示主界面', click: () => showWindow() },
      { label: '打开网页面板', click: () => shell.openExternal(st.baseUrl) },
      { type: 'separator' },
      { label: '启动服务', enabled: ['stopped', 'error'].includes(st.state), click: () => startService() },
      { label: '重启服务', enabled: ['running', 'attached', 'error'].includes(st.state), click: () => restartService() },
      { label: '停止服务', enabled: ['running', 'attached'].includes(st.state), click: () => stopService() },
      { type: 'separator' },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: Boolean(desktopSettings.openAtLogin),
        click: (item) => saveSettings({ openAtLogin: item.checked })
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          quitting = true;
          app.quit();
        }
      }
    ])
  );
}

/* ------------------------------ 服务控制 ------------------------------ */
async function startService() {
  try {
    const st = await host.start();
    pushLog({ ts: Date.now(), source: 'desktop', line: `服务就绪：${st.baseUrl}（${st.state}）` });
    return st;
  } catch (e) {
    pushLog({ ts: Date.now(), source: 'desktop', line: `服务启动失败：${e.message}` });
    if (win) win.webContents.send('desk:state', host.status());
    return host.status();
  }
}

async function stopService() {
  const st = await host.stop();
  pushLog({ ts: Date.now(), source: 'desktop', line: '服务已停止' });
  return st;
}

async function restartService() {
  const st = await host.restart();
  pushLog({ ts: Date.now(), source: 'desktop', line: `服务已重启：${st.baseUrl}` });
  return st;
}

/* ------------------------------- IPC ------------------------------- */
function registerIpc() {
  // timeoutMs 可选：不传时 service-host 按路径自动取（慢接口 60s）
  ipcMain.handle('desk:api', async (_e, { method = 'GET', path: p, body, timeoutMs } = {}) => {
    try {
      const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : undefined;
      const r = await host.request(String(method).toUpperCase(), p, body, ms);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, data: r.json };
    } catch (e) {
      return { ok: false, status: 0, error: e.message };
    }
  });

  ipcMain.handle('desk:status', () => host.status());
  ipcMain.handle('desk:tail', () => host.tail(300));

  ipcMain.handle('desk:svc', async (_e, op) => {
    if (op === 'start') return startService();
    if (op === 'stop') return stopService();
    if (op === 'restart') return restartService();
    return host.status();
  });

  ipcMain.handle('desk:settings', (_e, { op, patch } = {}) => {
    if (op === 'set') {
      const next = saveSettings(patch || {});
      // 缩放改完立刻生效，不用重启界面
      if (patch && 'zoom' in patch && win && !win.isDestroyed()) {
        const z = Number(patch.zoom);
        if (Number.isFinite(z) && z > 0) {
          try {
            win.webContents.setZoomFactor(z);
          } catch {
            /* ignore */
          }
        }
      }
      return next;
    }
    return desktopSettings;
  });

  ipcMain.handle('desk:shell', async (_e, { op, arg } = {}) => {
    const st = host.status();
    if (op === 'openExternal') {
      if (typeof arg === 'string' && /^https?:/i.test(arg)) await shell.openExternal(arg);
      return true;
    }
    if (op === 'openPanel') {
      await shell.openExternal(`${st.baseUrl}/?page=${encodeURIComponent(arg || '')}`);
      return true;
    }
    if (op === 'openPath') {
      await shell.openPath(arg || st.appRoot);
      return true;
    }
    if (op === 'showItem') {
      shell.showItemInFolder(arg || st.appRoot);
      return true;
    }
    return false;
  });

  ipcMain.handle('desk:app', async (_e, op) => {
    if (op === 'quit') {
      quitting = true;
      app.quit();
      return true;
    }
    if (op === 'hide') {
      win?.hide();
      return true;
    }
    if (op === 'minimize') {
      win?.minimize();
      return true;
    }
    if (op === 'devtools') {
      win?.webContents.toggleDevTools();
      return true;
    }
    if (op === 'reload') {
      win?.webContents.reload();
      return true;
    }
    if (op === 'pickFolder') {
      const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
      return r.canceled ? '' : r.filePaths[0];
    }
    return false;
  });
}

function buildMenu() {
  const st = () => host.status();
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: '应用',
        submenu: [
          { label: '显示主界面', accelerator: 'CmdOrCtrl+Shift+G', click: () => showWindow() },
          { label: '打开网页面板', click: () => shell.openExternal(st().baseUrl) },
          { type: 'separator' },
          { label: '隐藏到托盘', accelerator: 'CmdOrCtrl+W', click: () => win?.hide() },
          {
            label: '退出',
            accelerator: 'CmdOrCtrl+Q',
            click: () => {
              quitting = true;
              app.quit();
            }
          }
        ]
      },
      {
        label: '服务',
        submenu: [
          { label: '启动', click: () => startService() },
          { label: '重启', click: () => restartService() },
          { label: '停止', click: () => stopService() },
          { type: 'separator' },
          { label: '打开数据目录', click: () => shell.openPath(path.join(APP_ROOT, 'data')) }
        ]
      },
      {
        label: '视图',
        submenu: [
          { role: 'reload', label: '刷新界面' },
          { role: 'forceReload' },
          { role: 'toggleDevTools', label: '开发者工具' },
          { type: 'separator' },
          { role: 'resetZoom', label: '重置缩放' },
          { role: 'zoomIn', label: '放大' },
          { role: 'zoomOut', label: '缩小' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: '全屏' }
        ]
      },
      {
        label: '帮助',
        submenu: [
          { label: '仓库根目录', click: () => shell.openPath(APP_ROOT) },
          {
            label: '关于',
            click: () =>
              dialog.showMessageBox(win, {
                type: 'info',
                title: '关于',
                message: 'Foogle 指纹浏览器 · 桌面客户端',
                detail: [
                  `版本：${app.getVersion()}`,
                  `Electron：${process.versions.electron}`,
                  `Node：${process.versions.node}`,
                  `服务目录：${APP_ROOT}`,
                  `服务地址：${st().baseUrl}`
                ].join('\n')
              })
          }
        ]
      }
    ])
  );
}

/* ------------------------------ 生命周期 ------------------------------ */
loadSettings();

if (IS_SMOKE) {
  // 无窗口自检：托管服务 → 打两个接口 → 关停 → 退出
  app.whenReady().then(async () => {
    const out = { ok: false, steps: [] };
    try {
      host = new ServiceHost({ appRoot: APP_ROOT, userData: app.getPath('userData') });
      host.on('log', (e) => out.steps.push(e.line));
      const st = await host.start();
      out.status = st;
      const health = await host.health(3000);
      out.health = health;
      const accounts = await host.request('GET', '/api/accounts');
      out.accounts = accounts.json;
      const cfg = await host.request('GET', '/api/config');
      out.config = cfg.json?.config;
      out.ok = Boolean(health?.ok);
      await host.stop();
      out.stopped = host.status();
    } catch (e) {
      out.error = e.message;
    }
    console.log('SMOKE_RESULT ' + JSON.stringify(out, null, 2));
    app.exit(out.ok ? 0 : 1);
  });
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => showWindow());

    app.whenReady().then(async () => {
      host = new ServiceHost({ appRoot: APP_ROOT, userData: app.getPath('userData') });
      host.on('log', pushLog);
      host.on('state', (s) => {
        if (win && !win.isDestroyed()) win.webContents.send('desk:state', s);
        refreshTrayMenu();
      });
      host.on('event', (evt) => {
        if (win && !win.isDestroyed()) win.webContents.send('desk:event', evt);
      });

      registerIpc();
      buildMenu();
      createWindow();
      buildTray();
      applyLoginItem();
      registerHotkey();

      // 服务与界面并行起，界面自己有"启动中"状态
      startService();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
        else showWindow();
      });
    });

    app.on('window-all-closed', (e) => {
      if (!desktopSettings.closeToTray) {
        quitting = true;
        app.quit();
      }
      e?.preventDefault?.();
    });

    app.on('before-quit', async () => {
      quitting = true;
      globalShortcut.unregisterAll();
      if (host) {
        try {
          await host.stop();
        } catch {
          /* ignore */
        }
      }
    });
  }
}
