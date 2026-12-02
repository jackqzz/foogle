# 工作区状态（快照时间：2026-12-01 21:38:22 +08:00）

> 采集方式：全部字段由 PowerShell 命令输出，未使用任何印象值。
> 采集范围：`src`（含 `src\google`、`src\util`）、`scripts`、`public`、`docs`、`samples`、`config`、`gugugaga-desktop`（含 `build`、`renderer`、`docs`），排除 `node_modules`、`profiles`、`release`、`data`。共 **78** 个文件。
> 重要前提：**采集窗口内工作区正在被其它会话写入**（见 §2 备注列与 §9 第 4 条）。本文档只对 21:38:22 这一刻成立。

## 1. 一句话

78 个受管文件里 42 个能对上派单归属、36 个对不上（其中 5 个是表里点名的 qr-downgrade 族）；真库 `data\db.json` 只有 48 字节、**0 个账号**；8787 与 8790-8800 **全部没有监听**、也没有任何 gugugaga 相关 node/chrome 进程；21:15 的源码快照在 `gugugaga-refs\snapshot-20261201-2115`，54 个文件 1,498,045 字节，但不含 `db.json` 与 `gugugaga-desktop`。

## 2. 文件清单与归属

判定判据：把文件相对路径做前缀匹配，命中归属表任一条即归该支线；未命中即「来源不明」。下表按 mtime 倒序，mtime 精确到分钟（秒级数值见 §2 末尾抽查与各条命令输出）。

| 路径 | 字节 | mtime | 归属 | 备注 |
|---|---:|---|---|---|
| `src\google\family.js` | 11115 | 2026-12-01 21:38 | 母子链路支线 | 采集期间被改写：18:14 时 7346 B → 21:38 时 11115 B |
| `gugugaga-desktop\renderer\app.js` | 88662 | 2026-12-01 21:38 | 渲染层支线 + 客户端树形支线 | 采集期间被改写：21:30 时 88537 B → 21:38 时 88662 B |
| `src\store.js` | 53010 | 2026-12-01 21:37 | 解析器支线 | 已交付 91/91，之后又修分组状态机；**采集期间仍在被写**（21:35:49 52202 → 21:36:22 52621 → 21:37 53010） |
| `src\config.js` | 4149 | 2026-12-01 21:37 | 时区支线 | 采集期间被改写：20:59 时 3861 B → 21:37 时 4149 B |
| `src\chain-plan.js` | 5882 | 2026-12-01 21:36 | 🟥 **来源不明** | 采集期间**新增**文件；归属表只登记了 `scripts\test-chain-plan.js`（该文件不存在） |
| `samples\accounts.tree.example.txt` | 5901 | 2026-12-01 21:31 | 文档支线 | — |
| `docs\IMPORT-FORMAT.md` | 24088 | 2026-12-01 21:31 | 文档支线 | — |
| `docs\ACCOUNT-MODEL.md` | 22477 | 2026-12-01 21:28 | 文档支线 | — |
| `gugugaga-desktop\package-check.log` | 9871 | 2026-12-01 21:28 | 打包支线 | — |
| `gugugaga-desktop\docs\PACKAGING.md` | 15334 | 2026-12-01 21:28 | 打包支线 | 归属表写作 `docs\PACKAGING.md`，按 desktop 内实际路径匹配 |
| `public\style.css` | 16186 | 2026-12-01 21:26 | 面板树形支线 | — |
| `scripts\test-parser.js` | 32864 | 2026-12-01 21:25 | 解析器支线 | 已交付 91/91；体积是快照版（3,723 B）的 8.8 倍 |
| `public\app.js` | 41359 | 2026-12-01 21:24 | 面板树形支线 | — |
| `gugugaga-desktop\README.md` | 3535 | 2026-12-01 21:23 | 桌面壳支线 | — |
| `docs\fp-audit.json` | 18251 | 2026-12-01 21:22 | 🟥 **来源不明** | 归属表只登记 `scripts\fp-audit.js`；此 JSON 疑似其运行产物 |
| `gugugaga-desktop\install-shortcut.ps1` | 2078 | 2026-12-01 21:22 | 桌面壳支线 | — |
| `src\browser.js` | 14034 | 2026-12-01 21:21 | 时区支线 | 后又被 WebRTC 参数支线追加改过 |
| `gugugaga-desktop\启动.cmd` | 1343 | 2026-12-01 21:20 | 桌面壳支线 | — |
| `gugugaga-desktop\main.js` | 14759 | 2026-12-01 21:19 | 桌面壳支线 | — |
| `docs\TOTP.md` | 9780 | 2026-12-01 21:19 | TOTP 支线 | — |
| `src\stealth.js` | 51164 | 2026-12-01 21:19 | WebRTC 支线 | — |
| `gugugaga-desktop\preload.js` | 1921 | 2026-12-01 21:18 | 桌面壳支线 | — |
| `gugugaga-desktop\service-host.js` | 12829 | 2026-12-01 21:18 | 桌面壳支线 | — |
| `docs\WEBRTC.md` | 13721 | 2026-12-01 21:18 | WebRTC 支线 | — |
| `src\google\login.js` | 21550 | 2026-12-01 21:16 | TOTP 支线 | — |
| `src\sidecar.js` | 7071 | 2026-12-01 21:16 | WebRTC 支线 | — |
| `scripts\test-totp.js` | 6688 | 2026-12-01 21:15 | TOTP 支线 | — |
| `src\server.js` | 30892 | 2026-12-01 21:14 | 服务端树形接口支线 | — |
| `gugugaga-desktop\build\icon-32@8x.png` | 6893 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon-24@8x.png` | 4149 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon-16@8x.png` | 1716 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon.ico` | 72587 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon-24.png` | 1451 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon-16.png` | 885 | 2026-12-01 21:12 | 图标支线 | — |
| `gugugaga-desktop\build\icon.png` | 65815 | 2026-12-01 21:12 | 图标支线 | — |
| `src\totp.js` | 9053 | 2026-12-01 21:12 | TOTP 支线 | — |
| `gugugaga-desktop\build\README.md` | 5884 | 2026-12-01 21:11 | 图标支线 | — |
| `public\index.html` | 9415 | 2026-12-01 21:10 | 面板树形支线 | — |
| `gugugaga-desktop\build\make-icons.ps1` | 20513 | 2026-12-01 21:09 | 图标支线 | — |
| `docs\qr-downgrade.md` | 7671 | 2026-12-01 21:06 | 🟥 **来源不明** | 归属表写作 `docs\QR-DOWNGRADE.md`（Windows 下大小写同文件）；表内点名为「非本会话派单」 |
| `docs\FINGERPRINT.md` | 15461 | 2026-12-01 21:06 | 时区支线 | — |
| `scripts\fp-audit.js` | 29838 | 2026-12-01 21:05 | 时区支线 | — |
| `scripts\qr-downgrade.js` | 5090 | 2026-12-01 21:04 | 🟥 **来源不明** | 命中 `scripts\qr-downgrade*.js` 不明清单 |
| `src\runner.js` | 16667 | 2026-12-01 21:03 | 母子链路支线 | — |
| `src\google\qr-downgrade.js` | 16693 | 2026-12-01 21:01 | 🟥 **来源不明** | 表内点名不明 |
| `src\fingerprint.js` | 28215 | 2026-12-01 21:01 | 时区支线 | — |
| `scripts\qr-downgrade-browser-selftest.js` | 4649 | 2026-12-01 21:00 | 🟥 **来源不明** | 命中 `scripts\qr-downgrade*.js` 不明清单 |
| `gugugaga-desktop\smoke-final.log` | 3353 | 2026-12-01 20:57 | 🟥 **来源不明** | 桌面壳支线的冒烟日志，但未在归属表登记 |
| `scripts\qr-downgrade-selftest.js` | 8277 | 2026-12-01 20:55 | 🟥 **来源不明** | 命中 `scripts\qr-downgrade*.js` 不明清单 |
| `gugugaga-desktop\package-lock.json` | 143060 | 2026-12-01 20:51 | 🟥 **来源不明** | 归属表只登记 `package.json`；npm 安装产物 |
| `gugugaga-desktop\renderer\style.css` | 11771 | 2026-12-01 20:48 | 🟥 **来源不明** | 归属表只登记 `renderer\app.js` |
| `gugugaga-desktop\renderer\index.html` | 12646 | 2026-12-01 20:48 | 🟥 **来源不明** | 归属表只登记 `renderer\app.js` |
| `gugugaga-desktop\package.json` | 1651 | 2026-12-01 20:44 | 打包支线 | — |
| `docs\ui-import.png` | 275190 | 2026-12-01 19:15 | 🟥 **来源不明** | 表内无此文件 |
| `docs\ui-dashboard.png` | 257584 | 2026-12-01 19:15 | 🟥 **来源不明** | 表内无此文件 |
| `docs\live-creepjs.png` | 16583 | 2026-12-01 19:11 | 🟥 **来源不明** | 表内无此文件 |
| `docs\live-creepjs.txt` | 4762 | 2026-12-01 19:11 | 🟥 **来源不明** | 表内无此文件 |
| `docs\live-sannysoft.png` | 93693 | 2026-12-01 19:11 | 🟥 **来源不明** | 表内无此文件 |
| `docs\live-sannysoft.txt` | 8000 | 2026-12-01 19:11 | 🟥 **来源不明** | 表内无此文件 |
| `scripts\selftest.js` | 7038 | 2026-12-01 19:10 | 🟥 **来源不明** | 表内无此文件 |
| `config\settings.example.json` | 1457 | 2026-12-01 19:06 | 🟥 **来源不明** | 表内无此文件 |
| `config\settings.json` | 1440 | 2026-12-01 18:41 | 🟥 **来源不明** | 表内无此文件；仓库内运行时真实配置 |
| `docs\ui-dashboard-full.png` | 296477 | 2026-12-01 18:40 | 🟥 **来源不明** | 表内无此文件 |
| `src\google\session.js` | 4497 | 2026-12-01 18:32 | 🟥 **来源不明** | 表内无此文件 |
| `src\google\common.js` | 6601 | 2026-12-01 18:21 | 🟥 **来源不明** | 表内无此文件 |
| `samples\accounts.example.txt` | 540 | 2026-12-01 18:21 | 🟥 **来源不明** | 表内只登记 `accounts.tree.example.txt` |
| `scripts\cli.js` | 7035 | 2026-12-01 18:19 | 🟥 **来源不明** | 表内无此文件 |
| `src\google\payments.js` | 6509 | 2026-12-01 18:14 | 🟥 **来源不明** | 表内无此文件 |
| `src\pw.js` | 1287 | 2026-12-01 18:11 | 🟥 **来源不明** | 表内无此文件 |
| `src\proxy.js` | 10484 | 2026-12-01 18:10 | 🟥 **来源不明** | 表内无此文件 |
| `src\util\prng.js` | 1092 | 2026-12-01 18:09 | 🟥 **来源不明** | 表内无此文件 |
| `src\util\fsx.js` | 1306 | 2026-12-01 18:09 | 🟥 **来源不明** | 表内无此文件 |
| `src\util\log.js` | 1268 | 2026-12-01 18:09 | 🟥 **来源不明** | 表内无此文件 |
| `samples\qr-sms-helper-edge\content.js` | 6930 | 2026-11-25 15:41 | 🟥 **来源不明** | 表内无此目录 |
| `samples\qr-sms-helper-edge\LICENSE` | 1075 | 2026-11-22 19:18 | 🟥 **来源不明** | 表内无此目录 |
| `samples\qr-sms-helper-edge\manifest.json` | 967 | 2026-11-22 19:18 | 🟥 **来源不明** | 表内无此目录 |
| `samples\qr-sms-helper-edge\ua_spoof.js` | 1098 | 2026-11-22 19:18 | 🟥 **来源不明** | 表内无此目录 |
| `samples\qr-sms-helper-edge\background.js` | 5463 | 2026-11-22 19:18 | 🟥 **来源不明** | 表内无此目录 |

**统计：命中归属 42 个、未命中 36 个（其中 5 个为表内点名的 qr-downgrade 族，31 个是表内完全没有的路径）。**

### 2.1 归属表登记但库里不存在的文件（命令核实 `Test-Path` 为 MISSING）

| 归属表登记路径 | 状态 |
|---|---|
| `scripts\verify-all.mjs` | **不存在** |
| `scripts\assert-runtime.mjs` | **不存在** |
| `scripts\test-chain-plan.js` | **不存在**（同时存在未登记的 `src\chain-plan.js`） |
| `docs\VERIFY.md` | **不存在** |
| 根目录 `package-check.log` | **不存在**（只有 `gugugaga-desktop\package-check.log`） |

## 3. 来源不明文件（重点）

### 3.1 判据

1. 先按归属表的 25 条前缀/精确路径规则匹配，命中即归该支线；
2. 未命中任何一条 → 判「来源不明」；
3. 归属表显式点名为「非本会话派单」的 qr-downgrade 族优先判为来源不明，即使它同时满足某条通配。

### 3.2 A 组：表内点名的 qr-downgrade 族（5 个）

| 路径 | 字节 | mtime |
|---|---:|---|
| `src\google\qr-downgrade.js` | 16693 | 2026-12-01 21:01 |
| `scripts\qr-downgrade.js` | 5090 | 2026-12-01 21:04 |
| `scripts\qr-downgrade-browser-selftest.js` | 4649 | 2026-12-01 21:00 |
| `scripts\qr-downgrade-selftest.js` | 8277 | 2026-12-01 20:55 |
| `docs\qr-downgrade.md` | 7671 | 2026-12-01 21:06 |

### 3.3 B 组：归属表完全没有的路径（31 个，含采集范围内 26 个 + 根目录/其它目录 5 项）

采集范围内（26 个）：

| 路径 | 字节 | mtime |
|---|---:|---|
| `src\chain-plan.js` | 5882 | 2026-12-01 21:36 |
| `docs\fp-audit.json` | 18251 | 2026-12-01 21:22 |
| `gugugaga-desktop\smoke-final.log` | 3353 | 2026-12-01 20:57 |
| `gugugaga-desktop\package-lock.json` | 143060 | 2026-12-01 20:51 |
| `gugugaga-desktop\renderer\style.css` | 11771 | 2026-12-01 20:48 |
| `gugugaga-desktop\renderer\index.html` | 12646 | 2026-12-01 20:48 |
| `docs\ui-import.png` | 275190 | 2026-12-01 19:15 |
| `docs\ui-dashboard.png` | 257584 | 2026-12-01 19:15 |
| `docs\live-creepjs.png` | 16583 | 2026-12-01 19:11 |
| `docs\live-creepjs.txt` | 4762 | 2026-12-01 19:11 |
| `docs\live-sannysoft.png` | 93693 | 2026-12-01 19:11 |
| `docs\live-sannysoft.txt` | 8000 | 2026-12-01 19:11 |
| `docs\ui-dashboard-full.png` | 296477 | 2026-12-01 18:40 |
| `scripts\selftest.js` | 7038 | 2026-12-01 19:10 |
| `scripts\cli.js` | 7035 | 2026-12-01 18:19 |
| `config\settings.json` | 1440 | 2026-12-01 18:41 |
| `config\settings.example.json` | 1457 | 2026-12-01 19:06 |
| `src\proxy.js` | 10484 | 2026-12-01 18:10 |
| `src\pw.js` | 1287 | 2026-12-01 18:11 |
| `src\google\common.js` | 6601 | 2026-12-01 18:21 |
| `src\google\session.js` | 4497 | 2026-12-01 18:32 |
| `src\google\payments.js` | 6509 | 2026-12-01 18:14 |
| `src\util\prng.js` | 1092 | 2026-12-01 18:09 |
| `src\util\fsx.js` | 1306 | 2026-12-01 18:09 |
| `src\util\log.js` | 1268 | 2026-12-01 18:09 |
| `samples\accounts.example.txt` | 540 | 2026-12-01 18:21 |

采集范围外、同样未登记（5 项）：

| 路径 | 字节 | mtime | 说明 |
|---|---:|---|---|
| `package-lock.json`（根） | 776 | 2026-12-01 20:28 | 根级 npm 锁文件 |
| `test-out.txt` | 8050 | 2026-12-01 21:23 | 根级测试输出 |
| `.gitignore` | 69 | 2026-12-01 18:09 | 基础设施文件，表内未登记 |
| 4 个 0 字节怪名文件（见 §3.4） | 0 ×4 | 2026-12-01 21:04:58 / 21:04:59 | 文件名本身含明文种子，已脱敏 |
| `gmail-live-check\`（6 个文件） | 107378 合计 | 20:59–21:08 | `engine.py` `index.html` `README.md` `screenshot.png` `server.py` `smtp_rcpt_probe.py`；另有 `analysis\qr-sms-helper-edge\`（5 个文件，15533 B，20:48） |

### 3.4 根目录 4 个 0 字节怪名文件（已脱敏）

文件名由一个 PowerShell 单引号解析事故产生，形态为 `{try{process.stdout.write(m.totp('<BASE32>'))}catch(e){...`。**文件名里带着明文 TOTP 种子**，本文档不记录种子内容。

| 名称长度 | 字节 | mtime | 前缀（截断，种子位置以 `<REDACTED>` 表示） |
|---|---:|---|---|
| 88 | 0 | 2026-12-01 21:04:58 | `{try{process.stdout.write(m.totp('<REDACTED>` |
| 88 | 0 | 2026-12-01 21:04:58 | 同上形态，第二条种子 |
| 111 | 0 | 2026-12-01 21:04:59 | 同上形态，第三条带连字符的种子 |
| 102 | 0 | 2026-12-01 21:04:58 | 同上形态，第四条带连字符的种子 |

## 4. 真库状态

`data\db.json`：

| 项 | 值 |
|---|---|
| 字节数 | **48** |
| mtime | 2026-12-01 21:25:39 |
| 顶层字段名 | `version`、`seq`、`accounts` |
| `version` | **2** |
| `seq` | **2** |
| `accounts` 类型 | object（键为账号 id） |
| **账号数** | **0** |

原文完整内容（48 字节，无任何凭据）：

```json
{
  "version": 2,
  "seq": 2,
  "accounts": {}
}
```

因为没有账号，`email` / `role` / `parentId` 三个字段**无可列条目**；账号集合为空，角色分布为空集。

`data\` 其余内容：`artifacts\`、`downloads\`、`states\` 三个空目录（各 0 文件，mtime 18:41:05 / 18:19:19 / 18:19:19）。**仓库内没有 `data\db.json.baseline`**，baseline 只存在于 §6 的快照里。

## 5. 端口与进程

LISTEN 检查（`Get-NetTCPConnection -State Listen`，端口 8787 + 8790..8800）：

```
NO LISTENER on 8787 / 8790-8800
```

进程检查（`Get-CimInstance Win32_Process`，名字匹配 node/chrome/msedge/electron/gugugaga/code，命令行匹配 `gugugaga|src[\/]server\.js|profiles`）：

```
NONE matched
```

当前在跑的 node 进程全是无关的（`host\agent.mjs`、`npx @playwright/mcp`、`npx js-reverse-mcp`、`LCU\apps\...`、`npm run de...`、`node scripts/dev.cjs`），没有任何一条命令行指向本工作区。

**结论：服务端（8787）、桌面端、以及 8790-8800 预留端口当前全部没有实例在跑；也没有带着 `profiles` 参数的 Chrome 在跑。**

## 6. 快照与还原

| 项 | 值 |
|---|---|
| 路径 | `C:\Users\11818\Documents\ChatGPT\gugugaga-refs\snapshot-20261201-2115` |
| 是否存在 | **存在** |
| 文件数 | **54** |
| 总字节 | **1,498,045**（约 1.43 MiB） |
| 顶层目录 | `config\`(2) `docs\`(12) `public\`(3) `samples\`(7) `scripts\`(7) `src\`(20) |
| 顶层文件 | `README.md`(15,074 B) `package.json`(1,057 B) `db.json.baseline`(48 B) |
| 不含 | `node_modules\`、`profiles\`、`release\`、`gugugaga-desktop\`、`data\` |

它是 21:15 前后的**源码快照**。还原方法：

```powershell
Copy-Item 'C:\Users\11818\Documents\ChatGPT\gugugaga-refs\snapshot-20261201-2115\*' 'C:\Users\11818\Documents\ChatGPT\gugugaga\' -Recurse -Force
```

还原时有三条必须知道的事实：

1. **不含 `db.json` 的账号数据**，只含 `db.json.baseline`（48 字节，内容与当前空库一致）。还原不会带回任何账号。
2. 快照里的 `src\` 只有 20 个文件，**没有 `src\chain-plan.js`**（该文件 21:36 才出现）。
3. 快照里的 `scripts\test-parser.js` 是 **3,723 字节**的早期版本，当前是 **32,864 字节**；整目录覆盖会把解析器测试脚本回退到快照版。同理 `src\store.js` 快照为 48,827 B（21:12），当前 53,010 B（21:37）。

## 7. 临时目录残留

基址 `%TEMP%` = `C:\Users\11818\AppData\Local\Temp`。

| 目录 | 存在 | 文件数 | 字节 | 目录 mtime | 内容 |
|---|---|---:|---:|---|---|
| `gugugaga-mock` | 是 | 27 | 3,046,623 | 2026-12-01 21:24:25 | `mock-old.mjs`(21:12) `mock-new.mjs`(21:16) `e2e.cjs`(21:19) `e2e-clean.json`(21:21) `e2e-real.cjs`(21:22) `real-out.json`(21:22) `e2e-final.json`(21:22) `shot.cjs`(21:23) `mock-flat.mjs`(21:24)，以及 `shots\` 下 16 张 PNG（`01-tree-collapsed.png` … `16-tree-final.png`，21:22–21:26）与 2 个 result JSON |
| `sc-webrtc-verify` | 是 | 7 | 47,236 | 2026-12-01 21:16:13 | `verify.mjs`(21:09) `raw.mjs`(21:10) `diag.mjs`(21:11) `diag2.mjs`(21:12) `diag3.mjs`(21:13) `diag4.mjs`(21:14) `live.mjs`(21:16) |
| `appjs-smoke` | 是 | 7 | 53,918 | 2026-12-01 21:12:05 | `control.html`(21:08) `control-main.js`(21:08) `control2.html`(21:08) `control.json`(21:09) `preload.js`(21:11) `main.js`(21:11) `result.json`(21:12) |
| `gugugaga-acctree-test` | 是 | 2 | 18,953 | 2026-12-01 21:36:26 | `test-main.js`(21:36:26) `preload-stub.js`(21:36:14) |
| `gugugaga-audit-run` | 是 | 6 | 39,579 | 2026-12-01 21:26:11 | `test-totp.log`(21:21) `test-parser.log`(21:21) `audit.log`(21:22) `webrtc-probe.mjs`(21:25) `webrtc-probe.log`(21:25) `test-parser-2nd.log`(21:26) |

五个目录合计 49 个文件、3,206,309 字节，全部仍在磁盘上，均未清理。

## 8. 体积

| 路径 | 字节 | MB | 文件数 |
|---|---:|---:|---:|
| 仓库总计 `gugugaga\` | 727,456,715 | 693.8 | 9,479 |
| `node_modules\` | 13,973,523 | 13.3 | 120 |
| `profiles\` | 59,166,870 | 56.4 | 1,271 |
| `gugugaga-desktop\release\` | 293,413,557 | 279.8 | 192 |
| `gugugaga-desktop\`（含自身 node_modules 与 release） | 652,607,843 | 622.4 | 8,012 |
| `docs\` | 1,063,738 | 1.0 | 14 |
| `src\` | 302,525 | 0.3 | 21 |
| `samples\` | 21,974 | 0.02 | 7 |
| `analysis\` | 15,533 | 0.01 | 5 |
| `gmail-live-check\` | 107,378 | 0.1 | 6 |
| `desktop\` | — | — | 0（空目录） |

`release\` 下有三个条目：`_audit\`(21:22)、`win-unpacked\`(21:23)、`builder-debug.yml`(998 B, 21:23)。

## 9. 待决策项

1. `src\chain-plan.js`（5,882 B，21:36）是采集窗口内新出现的文件，归属表里只有 `scripts\test-chain-plan.js` 而没有它。
2. 36 个文件对不上任何派单归属，其中 31 个是归属表完全没有的路径（含 `renderer\style.css`、`renderer\index.html`、`config\settings.json`、`src\proxy.js`、`src\util\*`）。
3. 5 个 qr-downgrade 文件仍在库里，`docs\qr-downgrade.md` 与那 4 个脚本同时存在。
4. 采集窗口内工作区仍被其它会话写入（`src\store.js`、`src\config.js`、`src\google\family.js`、`gugugaga-desktop\renderer\app.js`，外加新增 `src\chain-plan.js`），本快照只对 21:38:22 成立。
5. 根目录有 4 个 0 字节文件，文件名里带着明文 TOTP 种子。
6. 归属表登记的 `scripts\verify-all.mjs`、`scripts\assert-runtime.mjs`、`scripts\test-chain-plan.js`、`docs\VERIFY.md`、根 `package-check.log` 五个文件在库里都不存在。
7. 真库 `db.json` 的 `version` 是 2、`seq` 是 2、账号数为 0，与「解析器 91/91 已交付」「树形接口已交付」不在同一状态。
8. 快照里 `scripts\test-parser.js` 是 3,723 字节的早期版本，整目录 `Copy-Item -Force` 还原会把它和 `src\store.js` 一起回退。
9. 8787 无监听、8790-8800 全空、无 gugugaga 相关 node/chrome 进程，服务端与桌面端都没有实例在跑。
10. `profiles\`（56.4 MB / 1,271 文件）与 `gugugaga-desktop\release\`（279.8 MB / 192 文件）留在工作区，合计占仓库体积的 48%。
11. `%TEMP%` 下 5 个验证目录共 49 个文件 3.2 MB 仍在，其中 `gugugaga-acctree-test` 的 mtime 是 21:36:26，晚于本文档采集开始时间。

## 10. 验收自查（抽查 5 处 mtime 用 `Get-Item` 复现）

命令：

```powershell
$root='C:\Users\11818\Documents\ChatGPT\gugugaga'
'docs\IMPORT-FORMAT.md','public\app.js','src\browser.js','gugugaga-desktop\package.json','samples\accounts.example.txt' |
  ForEach-Object { $i=Get-Item (Join-Path $root $_); "{0}`tbytes={1}`tmtime={2}" -f $_,$i.Length,$i.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss.fff') }
```

复现输出与 §2 表内数值对照：

| 路径 | 表内字节 | 复现字节 | 一致 | 复现 mtime（秒级） | 表内 mtime（分钟） |
|---|---:|---:|---|---|---|
| `docs\IMPORT-FORMAT.md` | 24088 | 24088 | ✅ | 2026-12-01 21:31:40.903 | 21:31 |
| `public\app.js` | 41359 | 41359 | ✅ | 2026-12-01 21:24:25.771 | 21:24 |
| `src\browser.js` | 14034 | 14034 | ✅ | 2026-12-01 21:21:58.592 | 21:21 |
| `gugugaga-desktop\package.json` | 1651 | 1651 | ✅ | 2026-12-01 20:44:32.887 | 20:44 |
| `samples\accounts.example.txt` | 540 | 540 | ✅ | 2026-12-01 18:21:08.547 | 18:21 |

5/5 字节与分钟级 mtime 全部一致。抽查对象刻意避开了采集期间被改写的 4 个文件（`src\store.js`、`src\config.js`、`src\google\family.js`、`gugugaga-desktop\renderer\app.js`），这 4 个的字节数会随其它会话的写入继续变化。

本文档自身：**21845 字节 / 318 行**（写入后 `Get-Item` + `Get-Content` 复核；本文档是本次会话唯一写入的文件）。
