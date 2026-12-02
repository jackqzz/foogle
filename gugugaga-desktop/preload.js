'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desk', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome
  },

  /**
   * 统一 API 通道：主进程代打 127.0.0.1:8787，页面不直连端口
   * method, path, body 必填；timeoutMs 可选（毫秒）。
   * 不传时主进程按路径自动取：/api/proxies/check、/api/batch、
   * /api/accounts/:id/proxy-check、/api/accounts/import → 60s；
   * /api/shutdown → 4s；其余 8s。
   */
  api: (method, path, body, timeoutMs) =>
    ipcRenderer.invoke('desk:api', timeoutMs ? { method, path, body, timeoutMs } : { method, path, body }),

  status: () => ipcRenderer.invoke('desk:status'),
  /** 历史日志尾部：[{ ts, line, source }]，与 onLog 推的结构一致 */
  tail: () => ipcRenderer.invoke('desk:tail'),
  service: (op) => ipcRenderer.invoke('desk:svc', op),

  settings: {
    get: () => ipcRenderer.invoke('desk:settings', { op: 'get' }),
    set: (patch) => ipcRenderer.invoke('desk:settings', { op: 'set', patch })
  },

  shell: (op, arg) => ipcRenderer.invoke('desk:shell', { op, arg }),
  app: (op) => ipcRenderer.invoke('desk:app', op),

  onLog: (cb) => {
    const h = (_e, d) => cb(d);
    ipcRenderer.on('desk:log', h);
    return () => ipcRenderer.removeListener('desk:log', h);
  },
  onState: (cb) => {
    const h = (_e, d) => cb(d);
    ipcRenderer.on('desk:state', h);
    return () => ipcRenderer.removeListener('desk:state', h);
  },
  onEvent: (cb) => {
    const h = (_e, d) => cb(d);
    ipcRenderer.on('desk:event', h);
    return () => ipcRenderer.removeListener('desk:event', h);
  },
  onGoto: (cb) => {
    const h = (_e, d) => cb(d);
    ipcRenderer.on('desk:goto', h);
    return () => ipcRenderer.removeListener('desk:goto', h);
  }
});
