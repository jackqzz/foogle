# Sidecar 指纹浏览器 · 桌面客户端

Windows 桌面壳，把 `gugugaga` 的本地控制台（`..\src\server.js`）当子进程托管起来：托盘常驻、开机自启、单实例、`Ctrl+Alt+G` 呼出。

## 三种启动方式

| 方式 | 操作 |
|---|---|
| 桌面快捷方式 | 双击桌面「**Sidecar 指纹浏览器**」（最小化启动，托盘可见） |
| 启动脚本 | 双击本目录 `启动.cmd`，或 `启动.cmd --smoke` 自检 |
| npm | `npm start`（= `electron .`）；开发态 `npm run dev` 带 devtools |

建/重建快捷方式（幂等覆盖，可重复跑）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1 -StartMenu
```

## 环境坑（踩过一次，记下来）

若当前终端里存在 `ELECTRON_RUN_AS_NODE=1`（nvm / VS Code / 某些 Node 工具会污染），`electron.exe` 会退化成纯 Node 解释器，于是主进程拿不到 Electron API，典型表现二选一：

- `TypeError: Cannot read properties of undefined (reading 'isPackaged')`
- 什么都不打印，**静默 exit 1**

`启动.cmd` 已用 `set ELECTRON_RUN_AS_NODE=` 清掉该变量，并把 `C:\nvm4w\nodejs` 前置到 `PATH`。手动跑 `npm start` 前请确认环境干净：

```cmd
set ELECTRON_RUN_AS_NODE=
npm start
```

## 架构一句话

Electron 壳用 `service-host.js` 托管 `..\src\server.js`（先探 `/api/health`，有实例就**接管**、没有再 spawn），页面**不直连端口**，全部经 `window.desk.api` 走 IPC 由主进程代发 HTTP；`index.html` 的 CSP 是 `connect-src 'none'`。

## 界面

六个页面：**概览 / 账号 / 任务队列 / 实时日志 / 设置 / 网页面板**。
托盘菜单含服务启停重启、开机自启、打开网页面板；窗口关闭默认缩到托盘（设置里可改）；`Ctrl+Alt+G` 全局呼出/隐藏；单实例锁，重复双击只是把已有窗口提到前台。

## 自检

```cmd
启动.cmd --smoke
```

无窗口跑一遍：托管/接管服务 → 打 `/api/health`、`/api/accounts`、`/api/config` → 退出，末尾打印 `SMOKE_RESULT { "ok": true ... }`，退出码 0。失败时 `启动.cmd` 会 `pause` 并打印 node 版本、electron 版本、8787 端口占用。

## 打包

```cmd
npm run dist
```

`electron-builder --win nsis --x64`，产物在 `release\`。`build.extraResources` 把**上级仓库**以 `from: "..", to: "app-runtime"` 塞进 resources（只带 `src/**`、`public/**`、`package.json`、`config/settings.example.json`、`node_modules/playwright-core/**`），所以打包后 `APP_ROOT = process.resourcesPath\app-runtime`，不需要用户装 Node；`files` 只收 `main.js`、`service-host.js`、`preload.js`、`renderer/**`、`build/icon.png`。

## 已知边界

- **接管语义**：检测到 8787 已有实例时只接管、不重启；客户端退出时**只断开 SSE，不发 `/api/shutdown`、不杀进程**（`status().owned === false` 即接管态）。自己 spawn 的才会优雅关停 + 硬杀兜底。
- **端口占用**：8787 被非本项目进程占用时，`/api/health` 探测失败会尝试 spawn，随后 30s 内不就绪 —— 看日志换 `PORT`。
- **webview 噪音**：网页面板里 `about:blank` 会打 `GUEST_VIEW_MANAGER_CALL` 报错，仅 devtools 可见，不影响功能。
- 慢接口（`/api/proxies/check`、`/api/batch`、`/api/accounts/:id/proxy-check`、`/api/accounts/import`）IPC 超时 60s，其余 8s；改缩放设置立即生效。
