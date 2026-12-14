# Foogle · 多账号编排

本地跑的一套「指纹浏览器 + 批量账号流水线」：每个账号一个独立 Chrome 实例（独立 `user-data-dir` + 独立指纹 + 独立代理），
本地 Web 面板负责导入、批量启动、状态落库，内置三条主线 Google 自动化：**自动登录 → 自动邀请家庭 → 自动关闭支付资料**
（另有一条二维码挑战降级，按现状记录，见 §5.4）。

三层关系是「一套服务，两个前端」：

- **服务**由 `src/server.js` 提供 HTTP、SSE 和任务队列，默认监听 `127.0.0.1:8787`。
- **网页面板**由同一个服务托管。`/app/` 提供构建后的 React 后台，`/` 提供 `public/` 中的原版面板。
- **桌面客户端**：`gugugaga-desktop/`（Electron 壳），把上面那个服务当子进程托管/接管，多一层托盘常驻、开机自启、`Ctrl+Alt+G` 呼出；
  页面**不直连端口**，全部经 IPC 由主进程代发 HTTP。用法见 **[gugugaga-desktop/README.md](gugugaga-desktop/README.md)**，
  打包与产物结构见 **[gugugaga-desktop/docs/PACKAGING.md](gugugaga-desktop/docs/PACKAGING.md)**。

账号之间还有一层**母子模型**（1 母 : 5 子，Google 家庭组 6 人上限的本地投影）：字段、状态机、迁移在
**[docs/ACCOUNT-MODEL.md](docs/ACCOUNT-MODEL.md)**，导入格式细节在 **[docs/IMPORT-FORMAT.md](docs/IMPORT-FORMAT.md)**。

![控制台](docs/ui-dashboard.png)

![一键导入](docs/ui-import.png)

```
                    ┌──────────────────────────── 本地控制台 http://127.0.0.1:8787
                    │  导入账号 / 批量启动 / 状态看板 / 日志流 / 任务队列
                    ▼
        ┌───────────────────────┐
        │  Runner（并发 + 重试） │  maxConcurrentInstances = 3
        └───────────┬───────────┘
                    │ 每个账号串行、账号之间并行
    ┌───────────────┼────────────────┬──────────────────┐
    ▼               ▼                ▼                  ▼
┌─────────┐   ┌─────────┐      ┌─────────┐        ┌─────────┐
│ 账号 A  │   │ 账号 B  │      │ 账号 C  │        │ 账号 N  │
│ Chrome  │   │ Chrome  │      │ Chrome  │        │ Chrome  │
│ profile │   │ profile │      │ profile │        │ profile │
│ 指纹#1  │   │ 指纹#2  │      │ 指纹#3  │        │ 指纹#N  │
│ 代理#1  │   │ 代理#2  │      │ 代理#3  │        │ 代理#N  │
└─────────┘   └─────────┘      └─────────┘        └─────────┘
```

## 1. 快速开始

### React 网页后台

新版网页后台包含账号和归档管理、代理池、池容器、任务日志、运维概览、自动化、系统账号、渠道与运行设置。新版入口是 `/app/`，根路径可以打开原网页面板。
指定或解绑已有 Roxy 窗口时，从母号详情中的「在旧版管理 Roxy 窗口」进入原网页面板。
右上角的「任务与日志」打开常驻右栏。切换页面时保留展开状态和当前标签，任务和日志列表可独立滚动。

#### 部署方式

生产环境使用一个 Node 进程。网页、登录、`/api/*` 和任务日志的 SSE 都通过同一个域名和端口访问。

| 入口 | 原版部署 | 新版部署 |
|---|---|---|
| `/` | Node 直接提供 `public/` 下的 HTML、CSS 和 JS | 继续提供原版面板 |
| `/app/` | 无此入口 | Vite 将 React、TypeScript 和 Tailwind CSS 构建到 `web/dist/`，由 Node 托管页面和资源 |
| `/qrs`、`/qrc` | Node 返回含内联样式和脚本的扫码页面 | Node 返回模板，浏览器加载独立的 CSS 和 JS，随源码发布 |

首次部署在项目根目录执行 `npm ci` 安装后端依赖。同步到含新版的发布提交后，在同一目录执行前端构建。构建机需要 Node.js 22.18 或更高的 22.x 版本，或 Node.js 24 以上。

```bash
npm --prefix web ci --include=dev
npm --prefix web run build
```

构建后，首次启动用 `./start.sh`，升级运行中的实例用 `./restart.sh`。打开 `http://127.0.0.1:8787/app/` 查看新版。

`web/dist/` 被 Git 忽略。部署时可在服务器构建，也可在 CI 构建后，把完整的 `web/dist/` 随同一版本的后端发布到服务目录。采用预构建产物时，服务器只需根目录的运行依赖和构建产物。若登录后 `/app/` 跳回 `/`，检查发布目录下的 `web/dist/index.html` 和 `web/dist/assets/`。

反向代理转发整个站点时，新增路由会直接生效。若采用路径白名单，在现有转发规则中确保 `/app`、`/app/*`、`/login`、`/api/*`、`/qrs`、`/qrc`、`/qrc/*`、`/qr/*` 以及 `/qr-queue.css` 和 `/qr-queue.js` 都能到达 Node 服务。`/api/events` 需要保持 SSE 流式响应。

Windows Electron 安装包若要提供新版 `/app/`，须先构建前端，再将 `web/dist/**` 加入 `gugugaga-desktop/package.json` 中 `extraResources` 的 `app-runtime` 文件筛选，使安装后的产物位于 `resources/app-runtime/web/dist/`。

#### 登录和访问

管理页面和扫码工作台通过 `/login` 使用系统账号登录。空库首次启动前，可在 `config/settings.json` 设置 `auth.adminEmail` 和 `auth.adminPassword` 来创建首个超级管理员。通过「系统账号」页面创建账号、重置密码和管理角色，操作范围由登录角色决定。

扫码工作台在 `/qrs`，`/qrc` 是别名。渠道账号登录后可访问本渠道和未归属账号的扫码数据。超管和管理员可访问管理后台。扫码操作在当前页反馈，换新和复核期间会及时更新状态。

超管和管理员在「渠道」页点击渠道 ID，可打开 `/qrs?cid=<渠道账号 ID>`。该视图按渠道范围展示队列，认领和扫码计入该渠道。「扫码日报」以 UTC+8 为日界，可查询指定区间及各渠道的扫码次数。

母号和子号列表支持按首次导入人筛选。账号详情显示导入人和导入时间，系统自动建档的账号显示为「系统」。

#### 本地开发和验证

前端开发时，在后端启动后执行 `npm --prefix web run dev`，打开 `http://127.0.0.1:5173/app/`。开发服务器会将 API 和二维码页转发到本机 8787。可通过 `FOOGLE_API_ORIGIN` 指向另一台本机测试实例。

`npm --prefix web test` 使用临时数据目录和合成测试账号验证 API 与前端业务规则。构建后可以用 `npm --prefix web run test:browser` 通过本机 Chrome 做浏览器回归。运维概览中的任务统计以当前服务进程为准。

要预览填充样例数据的新版页面，构建后运行 `node web/test/fixture-server.mjs --demo --port=8788 --build`，然后打开 `http://127.0.0.1:8788/app/overview`，用 `admin@example.test` / `foogle-demo` 登录。可用 `channel@example.test` / `foogle-scan` 登录演示扫码台 `http://127.0.0.1:8788/qrs`。演示实例使用单独的临时数据目录，服务停止后清理。

### 原网页面板

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga
npm i
npm start                     # 控制台 http://127.0.0.1:8787
```

打开面板 → 右上「导入账号」→ 粘贴账号 → 勾选行或用状态筛选 → 「批量启动 / 批量登录 / 一键链路」。

**只处理某个母号的子号：** 打开母号「详情 → 子号容器」，勾选子号或点「全选」。点「串行登录」只处理登录，不会自动打开 Cloud Shell。已有会话会跳过重复登录；没有会话时，由持有人在官方页面登录，返回账号页后复核邮箱再转下一个。之后按需重新勾选并点「串行办理 Cloud Shell」：必须是当前已登录的子号，验证和终端可用确认由持有人完成。可在抽屉或任务队列里跳过当前项。两种操作共享同一容器的队列；不同母号仍可并行。这里记录的是 Cloud Shell 可用性，不改变 Antigravity 开通状态。

命令行等价操作：

```powershell
node scripts/cli.js import samples\accounts.example.txt
node scripts/cli.js list --status=logged_in
node scripts/cli.js run --action=chain --status=pending --limit=3
node scripts/cli.js proxy-check --all
node scripts/cli.js stop
```

## 2. 四种浏览器模式（设置里可切）

| 模式 | 说明 | 适用 |
|---|---|---|
| **sidecar**（默认） | 用真实 `chrome.exe` 起独立 profile 窗口，只加 `--remote-debugging-port`，再由 Playwright 通过 CDP **接管** | Google 登录/家庭/支付这类风控敏感动作 |
| chrome | Playwright 直接 `launchPersistentContext(channel='chrome')` | 批量、无需登录态、要 headless |
| chromium | 用 Playwright 自带 chromium | 本机没装 Chrome |
| attach | 接入你自己已经开着的 `--remote-debugging-port=9222` 浏览器 | 复用已有会话/人工调试 |

sidecar 模式的关键差别：进程里没有 `--enable-automation`、没有 `--remote-debugging-pipe`，Chrome 就是普通用户双击启动的那一个，
指纹（UA/时区/语言/WebGL/Canvas/Audio）通过 `Page.addScriptToEvaluateOnNewDocument` + `Emulation.*` 注入，而不是改浏览器启动参数。

**WebRTC 在四种模式下不一样**：**sidecar / chrome / chromium** 三种是自己拉起的实例、启动参数在自己手里，都带
`--force-webrtc-ip-handling-policy`（有代理 → `disable_non_proxied_udp`，直连 → `default_public_interface_only`）；
**attach** 接的是你已经开着的浏览器，参数由那个实例决定，本仓库只保留页面层改写。

⚠️ `--webrtc-ip-handling-policy`（**不带 `force`** 的那个）在本机 Chrome 157 上会把 host 候选一起掐掉：
icecandidate 从 1 个掉到 **0 个**（`iceGatheringState` 照样走到 `complete`），等于 WebRTC 整体不可用——这比泄露更好认。
所以**默认不发**，确实要「彻底禁 WebRTC」时才开：`$env:SC_WEBRTC_LEGACY_POLICY=1`（或 `startSidecar(..., { webrtcLegacyPolicy: true })`）。
实测表与两层分工见 [docs/WEBRTC.md](docs/WEBRTC.md)。

手动复现同一条命令：

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --user-data-dir="C:\...\profiles\xxx@gmail.com" `
  --remote-debugging-port=9222 --remote-allow-origins=* `
  --lang=zh-CN --no-first-run --disable-blink-features=AutomationControlled `
  --force-webrtc-ip-handling-policy=default_public_interface_only   # 直连取值；带代理换成 disable_non_proxied_udp
```

## 3. 账号导入格式

一行一个账号，字段自动识别（邮箱 / 密码 / 2FA 密钥 / 代理 / 备用码）。分隔符不挑食——`----`、`—`、`=`、制表符、`|`、`｜`、`;`、`，`、`、`、`::`、双空格都认，而且**连字符长度随意**（`--` 与 `------` 等价）；`null` / `N/A` / `-` / `无` / `未知` 一律当空字段，不占位置。母号用 `[邮箱]` 段头或 `role=master` 开组，子号缩进或用 `parent=` 指定，1 母最多挂 5 子（Google 家庭组 6 人上限的本地投影）。

```
master@gmail.com-----密码---null--JBSWY3DPEHPK3PXP
solo.b@gmail.com|密码2|socks5://u:p@1.2.3.4:1080
solo.c@gmail.com:密码3
```

```
[master.a@gmail.com]
  child.a1@gmail.com----pw1----JBSWY3DPEHPK3PXP
  child.a2@gmail.com----pw2--------1.2.3.4:8080
```

- 2FA 支持 base32 密钥（`JBSWY3DP…` 或 `JBSW-Y3DP-EHPK-3PXP` 分组写法），也支持直接贴 `otpauth://totp/...?secret=XXXX`。
- 也可以粘 JSON：`[{"email":"","password":"","totp":"","proxy":""}]`，或 `{"masters":[{"email":"…","children":[…]}]}` 一次建整棵树。
- 重复导入不会覆盖已有密码/2FA/代理/母子关系，只补空字段（幂等）。
- 行内没写代理时，可用「默认代理」一次性补上；接口支持 `dryRun`（只算不写库）预览 `errors/warnings/groups`。

分隔符与占位词全表、键值别名、母子关系四种写法、错误码与接口返回结构，见 **[docs/IMPORT-FORMAT.md](docs/IMPORT-FORMAT.md)**；容量来源、状态机与迁移，见 **[docs/ACCOUNT-MODEL.md](docs/ACCOUNT-MODEL.md)**。样例文件：`samples/accounts.tree.example.txt`。

`data/db.json` 是本机账号库（明文，含密码）。**这是本地工具库，不要提交到任何仓库**（`.gitignore` 已排除 `data/`、`profiles/`）。

## 4. 指纹与反检测：一致性优先

工程设计上最重要的一条决定：**只改不会自相矛盾的东西**。

原因很直接——`addInitScript` 覆盖不到 Worker（`new Worker` / `SharedWorker` / Service Worker 有自己的全局作用域）。
主世界说 RTX 3060、Worker 报真实 RTX 3080；主世界说 6 核、Worker 说 16 核；UA 说 macOS、Worker 说 Windows——
这类**自证矛盾**比"两个号指纹一样"危险得多。所以机器级向量一律跟随真实硬件，只有 Worker 看不见的维度才随画像变化。

| 分组 | 是否随画像变化 | 说明 |
|---|---|---|
| UA / platform / 语言 / 时区 | UA 版本 ✅、语言 ✅、时区 ✅、平台 ❌ | 时区走 CDP，Worker 同步；平台锁真实 Windows。时区取**七级优先级**（账号 > 配置强制 > 代理实测 > 代理国家 > 语言 > 配置兜底 > 硬兜底），自动链路**跳过离群时区黑名单**（`Asia/Urumqi` / `Asia/Kashgar` 等），且**下发后必须回读 `Intl.DateTimeFormat().resolvedOptions().timeZone` 断言实测值**——见 [docs/FINGERPRINT.md §1.5](docs/FINGERPRINT.md#15-时区与代理国家的一致性) |
| 屏幕 / viewport / outer / DPR | ✅ | Worker 看不到，可安全伪造 |
| canvas / audio / 字宽 | ✅ | 绘制层亚像素扰动，不用像素噪点（噪点会被判 `rgba noise`） |
| plugins / mimeTypes / voices / mediaDevices / battery | ✅ | 仅主世界可见，补齐 headless 的空数组 |
| WebGL 厂商与 `MAX_*` | ❌（默认） | Worker 里是真实 GPU，改了就是自曝；`fingerprint.webglSpoof` 可强制打开 |
| 核心数 / 内存 | ❌（默认） | Worker 里是原生值；`fingerprint.varyHardware` 可强制打开 |

三个开关的取舍写在 [docs/FINGERPRINT.md](docs/FINGERPRINT.md#2-三个开关configsettingsjson--fingerprint)，
逐向量清单（含义、值来源、注入位置、Worker 是否可见）也在那份文档里：

**→ [docs/FINGERPRINT.md：指纹矩阵与一致性策略](docs/FINGERPRINT.md)**

### WebRTC：只换 IP，不删行

浏览器层挡「真实公网 IP 进候选」，页面层挡「页内能读到的地址」。页面层四个出口一起改，缺一个就白做：

| 出口 | 处理 |
|---|---|
| SDP | `a=candidate:` 行走候选串改写；`createOffer/createAnswer` **重造** `RTCSessionDescription`（对只读的 `.sdp` 赋值会静默失效） |
| `icecandidate` 事件 | `onicecandidate` 写成访问器 + `addEventListener` 用同一张 `WeakMap` 映射，`candidate/address/hostCandidate` 一并清洗 |
| `getStats()` | `Proxy` 包住原生 `RTCStatsReport`，清洗 `address/ip/relatedAddress/url`，`instanceof` 与 `toString` 保持原生 |
| `RTCIceCandidate` | 构造入参先清洗，再用原生构造器重造 |

地址规则：IPv4 → `192.0.2.0/24`、IPv6 → `2001:db8::/32`，同一原始 IP 恒定映射到同一个假地址（三个出口互相对得上）；
`127.0.0.1`、`0.0.0.0`、`*.local` mDNS 名原样保留。**不再删 SDP 行**——删掉 `typ host` 行会让 m-line 与候选对不上，
一眼就是改过的痕迹。细节、验证方法与残留风险见 [docs/WEBRTC.md](docs/WEBRTC.md)。

### 审计：用数据而不是感觉

```powershell
npm run audit          # 真实基线 vs 注入后 vs 第二个画像，三实例逐项对照
npm run audit:live     # 额外跑 bot.sannysoft.com 与 creepjs
```

当前实测结果（`docs/fp-audit.json`，最近一次快照）：

```
画像命中断言 24/24     注入后的每个向量都等于画像声明值
主世界 / Worker 一致 8/8  UA、platform、核数、内存、语言、时区、GPU、MAX_TEXTURE_SIZE 全对齐
双画像隔离 5/6         两号 canvas / audio / 像素读回 / 屏幕 / viewport 互不相同
反检测 14/14           plugins、voices、媒体设备、outer 尺寸、无 Headless、无 Electron、
                      iframe 一致、toString 原生、非 SwiftShader
时区一致性 9/9         七级优先级取到的值 = 注入后实测值，Worker 与主世界同区，不含离群时区
```

真实站点：

- **bot.sannysoft.com**：全部 `passed`（含 `Plugins is of type PluginArray`、`TRANSPARENT_PIXEL`、`CHR_DEBUG_TOOLS`、`SEQUENTUM`）
- **creepjs**：`like headless 25%` / `headless 33%` / `stealth 40%`，**未触发 `lies` 段**

### 另外几项自检

```powershell
npm run selftest           # 11 项：两实例指纹注入与隔离（无头，起 Chromium，不联网）
npm run selftest:headed    # 同上，可见窗口
npm test                   # 108 项：导入解析 / 母子建树 / 迁移 / TOTP / 代理串（离线）
node scripts/test-totp.js  # 36 项：TOTP 与 greg.totp 逐位对齐（离线；npm 脚本尚未注册）
node scripts/qr-downgrade-selftest.js   # 19 项：二维码降级全链路，本地 mock Google（离线）
```

完整清单、每条是否起 Chrome / 是否联网、以及最近一次的真实条数，见 **[§10](#10-自检一览)**。

## 5. 四条 Google 自动化

所有动作都在 `src/google/` 下，选择器和文案判断**集中可改**，失败一律留证（截图 + DOM 快照到 `data/artifacts/<邮箱>/`）。
5.1–5.3 是主线交付；**5.4 不是本仓库主线交付**，按现状记录。

### 5.1 自动登录（`login`）

1. 先探活（`myaccount.google.com` 主机名判断，不看 URL 里的 `continue=` 参数——这里踩过坑）；
2. 走 `accounts.google.com/signin`，填邮箱 → 下一步；
3. 等密码框期间**并行盯着异常态**：`signin/rejected`（被拒）、验证码、停用、密码错、账号不存在——命中就立刻返回，不空等；
4. 填密码 → 提交 → 轮询结果；
5. 命中 TOTP 页（`input[name=totpPin]`）→ 用账号里的 2FA 密钥算 RFC6238 码自动填，窗口剩余 <6 秒会等下一轮；
6. 命中短信/设备确认 → 状态置 `needs_verification`；若设置了 `login.challengeWaitMs`，会保留窗口等你手动点完再回来收尾；
7. 成功则 `storageState` 落盘到 `data/states/<邮箱>.storageState.json`，并把状态写成 `logged_in`。

状态机：`logged_in / otp_required / needs_verification / captcha / blocked / bad_password / suspended / error`，
每个状态都在面板上有对应颜色和 `statusDetail`。

#### 第 5 步的 TOTP 细则

`src/totp.js` 的基准不是「RFC 怎么写」，而是 `python -m greg.totp`——**同一串 secret，两边必须给出同一个 key**，
`scripts/test-totp.js` 的断言全部钉在 `keyHex / mode / chars / bits / droppedBits / keylen` 这些与时间无关的量上：

- **逐位一致**：密钥由 `google-ultra/registration` 那条流程生成，码对不对的唯一裁判是 Google 收不收，所以按 `greg.totp` 的行为对齐。
- **`std` / `lenient` 选路**：`len` 是 8 的倍数走 `std`（一位不丢），否则走 `lenient`（5 bit 一组，尾部余位丢弃）。
- **认多种贴法**：裸串、4 位分组（`JBSW-Y3DP-…`）、`otpauth://totp/...?secret=`、以及 **`https://example.com/#SECRET`**（取 `#` 之后并 URL 解码）。
- **`0/1/8/9` 纠错**：`O→0`/`I→1`/`B→8`/`G→9` 这类抄错的救法，**只在 `lenient` 路径生效**；`std` 路径不纠错、含 `9` 直接报错（与 python 一致）。
- **只在页面明确报错时才重试一次**：`totpVerdict()` 判 `rejected`（命中「验证码错误 / Incorrect code」等文案）才从 `candidates()` 里换一个
  **没试过且码不同**的变体重试，最多 1 次；`accepted` / `unknown` 不重试。
- **失败落盘不含密钥明文**：`data/artifacts/<邮箱>/totp-<时间戳>.json` 只存 `keyHex`（key 的十六进制指纹）、`mode`、`tried`、
  `codePrefix`（码的前 2 位）与 `verdict`；日志同样只打码前 2 位。

完整规则、候选优先级（`lenient → prepend0 → pad4 → … → std`）与排查读法见 **[docs/TOTP.md](docs/TOTP.md)**。

### 5.2 自动邀请家庭（`family`）

1. 复用 sidecar 实例，先确认登录态（没登录就先跑 5.1）；
2. 打开 `families.google.com/family/invite`，失败回落到 `myaccount.google.com/family/details`；
3. 点「邀请家庭成员 / Invite family member」→ 填被邀请邮箱 → 「发送」；
4. 结果归类：`sent / limit（人数上限）/ conflict（对方已在别的家庭）/ rejected（Google 拒绝）/ captcha / unknown`；
5. 被邀请邮箱来源：**母号链路下优先用自己名下的子号**（`planChain`，按 `capacity` 截断）> 任务参数 `invitees` > 设置里的「家庭邀请目标邮箱」列表；每号默认最多 5 个（`family.perAccountInviteLimit`）。

前置条件（Google 侧的硬规则，工具不替你绕）：邀请方需 18+ 且是家庭管理员；一个 Google 账号同时只能在一个家庭里；
被邀请方要在有效期内点邮件里的接受链接。

### 5.3 自动关闭支付资料（`payments`）

1. 打开 `pay.google.com/.../home/settings`；
2. 先判定：已是关闭态 / 从来没建过支付资料（只有「添加付款方式」）→ 直接算成功；要求重新输密码 → `need_reauth`；
3. 点「关闭支付资料」→（如有）选关闭原因 → 勾确认 → 「关闭」→ 二次确认；
4. 校验：出现「支付资料已关闭」或页面回到未设置态 → `closed`，账号统计 `paymentsClosed +1`；
   出现「尚有余额 / 未结清」→ `blocked` 并记录原文。

### 5.4 二维码挑战 → 短信验证降级（`qrdowngrade`）· 按现状记录

> 这条**不是本仓库主线交付**。整套逻辑是从一份第三方 MV3 扩展（`qr-sms-helper-edge`）复刻进 `src/google/qr-downgrade.js` 的，
> 这里只客观描述它做什么、停在哪儿；Google 前端一改就可能失效，不按主线能力对待。

流程四步：

1. 登录轮询里 `classify()` 认到二维码挑战（`qr_challenge`），或能从页面上的二维码图里解出 `g.co/verify/*` 短链；
2. 短链 `fetch` 展开，正则抓出 `devicephoneverification/begin?...` 的完整地址；
3. 从 begin 页取 `at`（CSRF）/ `dsh`（流程句柄）/ `tl`（会话标记）三个 token，连打两个 `batchexecute` RPC 把「可用短信通道」写进验证状态，
   再走 `/devicephoneverification/consent?...` 拿 `rid`；
4. 响应命中 `[3,null,4]` 即判定降级成功 → 跳到带 `&idv_xdevice=1` 的短信页，账号状态落 `sms_required`；失败原路退回 `needs_verification` 等人工。

伪装只作用在 `accounts.google.com` / `g.co`（iPad UA + 摘掉 `Sec-CH-UA*`），用完 `restore()` 还原，不影响同 context 的其他账号。
**短信环节本身没有做**（填号码 / 收码 / 接码平台），降级成功后停在造好的短信页。
降级链、两个已修掉的坑、以及继续做要接的落点见 **[docs/qr-downgrade.md](docs/qr-downgrade.md)**。

## 6. 面板与接口

| 面板能力 | 说明 |
|---|---|
| 状态看板 | 每个号的 状态 / 代理出口 IP / 指纹摘要 / 登录·邀请·支付计数 |
| 树形视图 | 母号打头、子号缩进挂在下面，带 `used/capacity` 名额徽标与超容量高亮；可切「树形 / 扁平 / 仅母号 / 仅子号」 |
| 三段式导入 | ① 粘贴文本 → ② 预览（`dryRun`，逐行标「新 / 已存在」，列新增·更新·跳过·冲突 + 树形分组）→ ③ 确认写入 |
| 批量按钮 | 批量启动 / 登录 / 邀请 / 关支付 / 一键链路 / 核对状态 / 关闭实例 |
| 任务队列 | 实时显示 queued/running/done/failed 与耗时 |
| 日志流 | SSE 推送，不会刷丢 |
| 行内操作 | 启动 / 登录 / 邀请 / 关支付 / 链路 / 核对 / 置前 / 测代理 / 停止 |
| 导出 | `GET /api/export?secrets=1` 导出 JSON（含状态、指纹、统计） |

主要接口：

```
GET    /api/accounts?status=&q=        账号列表 + 统计（扁平，默认）
GET    /api/accounts?tree=1            母子树：tree[]（母号带 slots 与 children[]）+ standalone[] + stats
GET    /api/accounts/:id/children      某母号的子号 + 名额（master / children[] / slots）
POST   /api/accounts/:id/adopt         把未分组账号挂到该母号下（容量不足 → 409，原子，一个都不挂）
POST   /api/accounts/:id/release       解除归属，子号回落 standalone
POST   /api/accounts/import            一键导入；`dryRun:true` 只算不写库，返回 errors/warnings/groups
PATCH  /api/accounts/:id               改密码/2FA/代理/备注
POST   /api/accounts/:id/<action>      launch|login|family|familyaccept|qrdowngrade|payments|chain|verify|probe|warmup|close|focus|proxy-check|fingerprint
POST   /api/batch                      {action, ids|status, invitees}
POST   /api/proxies/check              批量代理体检（出口 IP + 国家 + 时区）
GET    /api/events                     SSE：log / account / job
GET    /api/config  PATCH /api/config  运行参数
POST   /api/stop-all                   关掉所有实例
POST   /api/shutdown                   优雅退出（需本机 + x-sc-shutdown: 1）
```

## 7. 代理要求

- `sidecar` 模式：`--proxy-server` 只吃 `http://host:port` 或 `socks5://host:port`，**不支持带账号密码的代理**（Chrome 限制）。带密码会告警并直连，请改用 IP 白名单，或把该号切到 `chrome` 模式（Playwright 会代做代理认证）。
- `chrome / chromium` 模式：`http` 与 `socks5` 都支持账号密码。
- 开户前建议先跑「测代理」：出口 IP、国家、时区都会回填，并据此自动对齐指纹时区（`proxyCountry` → `TZ_BY_COUNTRY`）。

## 8. 已知限制（都是 Google 侧的现实）

1. **Google 对自动化登录有硬拦截**：`/v3/signin/rejected`（「此浏览器或应用可能不安全」）在 headless、被标记的机房 IP、全新无 cookie 的 profile 上出现率很高。工具会如实记成 `blocked` 并留截图，不会假装成功。降低命中率的做法：sidecar 模式 + 与账号国家一致的住宅/IP 白名单代理 + 每号独立 profile 长期养。
2. **账号不存在会回落到同一个通用拦截页**（反枚举），所以用假号测试时看起来像「被风控」，别据此判断代码坏了。
3. **人机验证（reCAPTCHA / 短信确认）不做绕过**，一律停在 `captcha`/`needs_verification`，等人工接管（`login.challengeWaitMs` > 0 时会保留窗口）。
4. **Google 前端随时改版**：`SEL`（选择器候选数组）和 `NEEDLE`（文案关键字）都写在 `src/google/login.js` 顶部，改一处即可。选择器全落空时会自动 dump 一份 `*-label.txt`（含 `input/button` 的 `type/name/id/aria-label/jsname/placeholder`），照着补就行。
5. 同一个 profile 目录不能被两个 Chrome 同时占用：占了会明确报「profile 目录被另一个 Chrome 占用」，不会静默串号。
6. **`stats.paymentsClosed` 只统计真的执行了关闭的那一次**：判定收在 `src/chain-plan.js` 的 `paymentsStatDecision()`，
   只有 `state === 'closed'` 才 +1；`already_closed`（本来就是关的）与 `no_profile`（从来没建过支付资料）**只写 history、不计数**。
   口径已修，但**早先跑出来的虚高数字不会自动回退**——旧库里 `paymentsClosed` 可能大于真实关闭次数。
7. **母子链路是「母号邀请 → 子号入队接受」，不是一条 job 干到底**：母号 `chain` 只邀请**自己的**子号（`planChain` 按 `capacity` 截断，
   超出部分只告警不邀请），邀请确实发出去的子号才被 `familyaccept` 入队；子号侧登录后走 `familyaccept` 接受邀请
   （`config.family.autoAcceptOnChildChain=false` 可关掉自动接受，`autoInviteChildren=false` 可回落到手写 `invitees`）。
   同一母号的绑定子号共用一个容器，浏览器任务串行；不同母号的独立容器仍受全局 `maxConcurrentInstances` 限制。
8. **桌面客户端装到 `C:\Program Files` 运行时会写不进安装目录**：`src/server.js` 启动即在 `APP_ROOT` 下建
   `config/settings.json`、`profiles\`、`data\`。NSIS 默认 `perMachine:false`（装到 `%LOCALAPPDATA%\Programs`，可写）没有这个问题；
   手动装进 `C:\Program Files` 就会失败。彻底修要把 `profilesDir`/`dataDir` 指到 `app.getPath('userData')`，属源码改动。
   见 [gugugaga-desktop/docs/PACKAGING.md](gugugaga-desktop/docs/PACKAGING.md)。

## 9. 目录结构

```
src/
  server.js          本地控制台（HTTP + SSE + 静态资源 + 母子树 / adopt / release）
  runner.js          任务队列：跨容器并发、同账号和同容器互斥、重试、状态落库、doChain 按 plan 分 master/child/solo
  chain-plan.js      链路纯判定层：planChain / applyPlanQueue / paymentsStatDecision（无浏览器依赖，可单测）
  browser.js         实例开关：sidecar / chrome / chromium / attach，注入指纹 + WebRTC 启动参数
  sidecar.js         真实 chrome.exe 启动 + CDP 端点探测 + 收尸 + webrtcArgs()
  fingerprint.js     画像生成 + GPU 分档 + 真实机器向量 + 七级时区优先级（resolveTimezone）
  stealth.js         页面端注入脚本（页面作用域函数，可被 node --check 校验）
  config.js          默认配置 + settings.json 读写
  pw.js              playwright-core 懒加载
  proxy.js           代理串解析 + CONNECT/SOCKS5 自实现体检
  store.js           JSON 账号库 + 一键导入解析器 + 母子模型 + v1→v2 迁移
  totp.js            RFC6238（对齐 greg.totp）
  google/
    login.js         登录状态机（含 TOTP、二维码挑战识别、异常态识别）
    qr-downgrade.js  二维码挑战 → 短信验证降级（非主线，按现状记录，见 §5.4）
    family.js        家庭邀请（含接受邀请的选择器与文案）
    payments.js      关闭支付资料
    session.js       登录态探活 / storageState 落盘
    common.js        多选择器兜底、截图、DOM 快照
  util/              fsx.js / log.js / prng.js
public/              面板（原生 JS，无构建）：树形视图、三段式导入预览
scripts/
  cli.js  test-parser.js  test-totp.js  selftest.js  fp-audit.js
  qr-downgrade.js  qr-downgrade-selftest.js  qr-downgrade-browser-selftest.js
gugugaga-desktop/    Electron 桌面壳（main.js / service-host.js / preload.js / renderer/）
  docs/PACKAGING.md  打包流程、产物结构、extraResources 缺陷、已知坑
docs/
  FINGERPRINT.md     指纹矩阵 / Worker 一致性 / 七级时区 / 三个开关 / 天花板
  WEBRTC.md          四出口清洗 / 两层分工 / --webrtc-ip-handling-policy 实测
  TOTP.md            与 greg.totp 对齐 / std·lenient 选路 / #SECRET / 纠错 / 重试
  ACCOUNT-MODEL.md   1 母 : 5 子 / 字段 / 状态机 / 迁移 / 并发闸门
  IMPORT-FORMAT.md   分隔符全表 / 键值别名 / 母子写法 / 错误码 / 接口返回
  qr-downgrade.md    二维码降级的扩展分析与接入记录
  fp-audit.json      最近一次审计的完整数据
  live-*.txt|png     sannysoft / creepjs 的原始判定与截图
data/                db.json / artifacts/ / states/ / downloads/
profiles/            每个账号一个 Chrome user-data-dir
```

## 10. 自检一览

`package.json` 里目前**没有** `test:totp` 与 `verify` 这两个脚本（别照着敲）；`selftest*` / `audit*` / `test` / `selftest:qr` 都有别名。
下表统一给可直接复制的命令，并标明是否起 Chrome、是否联网。

| 命令 | 内容 | 起 Chrome | 联网 | 最近一次实测 |
|---|---|---|---|---|
| `npm test`（= `node scripts/test-parser.js`） | 导入解析 / 分隔符 / 母子建树 / 容量 / 迁移 / TOTP / 代理串 | ❌ | ❌ | **通过 108/108**，退出码 0 |
| `node scripts/test-totp.js` | TOTP 与 `greg.totp` 逐字段对齐 + RFC 6238 官方向量 | ❌ | ❌ | **通过 36/36**，退出码 0 |
| `node scripts/qr-downgrade-selftest.js`（`npm run selftest:qr`） | 二维码降级全链路，本地 mock Google | ❌ | ❌ | **全部通过 19/19**，退出码 0 |
| `node --check src/chain-plan.js` | 链路纯判定层语法/模块加载（`test-chain-plan.js` 尚未提交） | ❌ | ❌ | 退出码 0 |
| `npm run selftest` / `selftest:headed` | 两实例指纹注入与隔离，11 项 | ✅ headless / 可见 | ❌ | 本轮未跑（不在本次范围） |
| `npm run selftest:qr:env` | navigator 伪装 + 请求头改写 + `restore()` 还原，12 项 | ✅ | ❌ | 本轮未跑 |
| `npm run audit` | 24 项画像断言 + 8 项 Worker 一致性 + 14 项反检测 + 9 项时区 + 双画像隔离 | ✅ | ❌（`about:blank`） | 本轮未跑；数字取自 `docs/fp-audit.json` 快照 |
| `npm run audit:live` | 追加 bot.sannysoft.com / creepjs 实站判定 | ✅ 可见窗口 | ✅ | 本轮未跑 |

`node scripts/test-parser.js` 的用例数一直在长（当前 108 条：新增用例 88 + 兼容性收尾），条数本身不是契约，
看末行 `通过 N/N` 与退出码即可；它跑完会断言 `data/db.json` 未被改动。
