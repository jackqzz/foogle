# qr-sms-helper-edge 分析 + 接入（L0 / L1 分层）

对象：`C:\Users\11818\Downloads\qr-sms-helper-edge.zip`（MV3 扩展 v1.1.0，5 文件 7.5 KB）
结论：**它把 Google 登录的「手机扫码验证」降级成「收短信验证码」**。已重写为编排器内的两级通道，
不装扩展：**L0 走 HTTP 侧通道（无 JS 指纹面），L1 用 CDP 浏览器内兜底。**

---

## 1. 原扩展做了什么

| 文件 | 作用 |
|---|---|
| `manifest.json` | 权限 `declarativeNetRequest` + `scripting`；host 仅 `accounts.google.com` / `console.cloud.google.com` / `g.co`；`ua_spoof.js` 以 `world: "MAIN"` 在 `document_start` 注入 |
| `background.js` | ① 两条 DNR 规则把 UA 换成 iPad Mini / iPhone 并删掉全部 `Sec-CH-UA*` ② `handleDowngrade()` 跑完整降级链 |
| `content.js` | 浮动面板；Cloud Console 自动点 Cloud Shell → `Verify`；QR 页用 `BarcodeDetector` 解码，正则兜底提 `g.co/verify/*`；成功后改 URL 跳短信页 |
| `ua_spoof.js` | 主世界改写 `navigator.userAgent / appVersion / platform / vendor / maxTouchPoints / userAgentData` |

### 降级链（background.js:70-131）

```
qrUrl (g.co/verify/XXX 或 devicephoneverification/begin?...)
  ├─ 短链展开 → 正则抓 begin URL
  ├─ fetch begin 页 → SNlM0e(at) / Qzxixc(dsh) / key:'ds:0' 的 data:["ADG-…"](tl)
  ├─ POST batchexecute  rpcids=MypxBd  source-path=/devicephoneverification/initiate
  │     [tl, dsh, false, null, null, false, null, null, "browser"]
  ├─ GET  /devicephoneverification/consent?flow=browser&plt&dsh=…&hl=en&tl=…
  │     正则抓 UUID → rid
  ├─ POST batchexecute  rpcids=YDtwf   source-path=/devicephoneverification/modacintro
  │     [null, rid, dsh, 7, null, tl, false]
  └─ 响应含 "[3,null,4]" ⇒ 降级成功
       → /challenge/iap/qrcode 改成 /challenge/iap + &idv_xdevice=1
```

`[3,null,4]` 是 Google「验证方式状态」里代表短信通道可用的数组；`idv_xdevice=1` 让前端按
「设备已确认」渲染，直接出国家码 + 手机号 + 发码界面。

三个设计要点：必须 iOS UA（桌面走扫码分支）、必须删 `Sec-CH-UA*`（iOS Safari/WKWebView 不发 UA-CH）、
不能改 `innerWidth/innerHeight`（Google Closure 布局重绘会重置页面状态）。

---

## 2. 为什么分 L0 / L1

实测（`scripts/_probe-ua-consistency.mjs`，真 Chromium，同时读主线程 / Worker / HTTP 头）：

| 路线 | 主线程 | Worker | 请求头 | CH-UA |
|---|---|---|---|---|
| 基线 | 桌面 | 桌面 | 桌面 | `"Windows"` |
| JS `defineProperty`（扩展做法） | iPad | **桌面** | 桌面 | **Windows** |
| CDP `Emulation.setUserAgentOverride` | iPad | **iPad**（自动穿透） | iPad | `sec-ch-ua=` 空 / `"iPad"` / `?1` |

两条结论决定了架构：

1. **JS 层改不到 Worker**（`WorkerNavigator` 是原生的），扩展在这条原则上自己踩坑；CDP override 作用在 target 上，Worker 白拿。
2. **Playwright 的 APIRequestContext 根本不发 `sec-ch-ua*`**（`scripts/_probe-http-transport.mjs`）。所以「不在页面里跑」的 HTTP 通道天生没有 UA-CH 矛盾，也不需要 JS。

于是：

| | L0 HTTP 侧通道 | L1 浏览器内通道 |
|---|---|---|
| 载体 | `context.request`（共享 cookie）+ iPad UA 头 | CDP UA override + 页面内 `fetch` |
| 指纹面 | **无 JS 环境**，只有两个请求头 | 完整浏览器指纹，Worker 一致 |
| 代价 | 若 Google 校验浏览器侧信号则失效 | `navigator.platform` 在 Worker 里仍是 Win32 等残余 |
| 定位 | 默认路径 | L0 失败时兜底 |

---

## 3. 代码结构

`src/google/qr-downgrade.js`

```js
// 纯逻辑（可单测）
isQrChallengeUrl(url)                     // 是否二维码挑战页
extractTokens(html)                       // at / dsh / tl
findBeginUrl(html, origin)
computeNextUrl(url)                       // qrcode → iap + idv_xdevice=1
decideTransport({transport, l0Ok, l0Error})   // L0/L1 编排决策
planSmsOpen({smsOpenUa, bounced, mobileEnvActive}) // 短信页身份（E2）

// L0
runDowngradeFlow({request, origin, qrUrl, rpc, ua, log})  // 纯 HTTP 全流程
httpTransport(context)                    // context.request（cookie 自动）
detachedHttpTransport(context)            // 完全脱离浏览器 + 灌 cookie

// L1
runFlowInPage(page, {qrUrl, origin, rpc}) // 页面内 XHR
openMobileWindow(context, page, {ua, origins, reloadOnRestore}) // 返回可延迟释放的 handle
applyMobileEnv(context, page, opts)       // 兼容旧签名：用完立即还原

// 编排
downgradeQr(page, context, account, opts) // L0 → L1 → 跳转 → 还原策略
```

### 决策函数

`decideTransport`：

| transport | L0 成功 | L0 失败 |
|---|---|---|
| `http` | 用 L0，永不 L1 | 直接报错，不兜底 |
| `browser` | 跳过 L0 | 只用 L1 |
| `auto`（默认） | 用 L0 | 切 L1 |

`planSmsOpen`（对应评估里的 E2）：

| smsOpenUa | 行为 |
|---|---|
| `desktop` | 强制先还原成桌面身份再开短信页 |
| `mobile` | 保持 iPad 身份开 |
| `auto`（默认） | 先桌面；被弹回扫码页则转移动端重试 |

`holdEnvUntil`（对应 E3）：`verifyEnd`（默认，句柄交回调用方，登录流程结束统一释放）/ `navigate`（跳转完立刻还原）。

### 接入点

| 文件 | 改动 |
|---|---|
| `src/google/login.js` | `classify()` 增 `qr_challenge`；密码前 + 结果轮询 + 验证页三处挂自动降级；`loginGoogle` 包一层 wrapper，`qqFinalizers` WeakMap 保证移动端环境一定释放；`sms_required` 结果带 `stage` / `smsOpenedWith` |
| `src/config.js` | `login.qrDowngrade = { enabled, transport, smsOpenUa, holdEnvUntil, reloadBeforeDecode, ua, rpc }` |
| `src/runner.js` | 动作 `qrdowngrade` + `doQrDowngrade()`；`STATUS_FROM_LOGIN` 增 `sms_required` |
| `src/store.js` | 状态 `sms_required: '需短信验证码'` |

状态机：`qr_challenge` → 成功 `sms_required`（停在短信页）/ 失败退回 `needs_verification`。
`chain` / `family` / `payments` 复用 `loginGoogle`，自动继承。

RPC 名与成功标记全部外置到 `config.login.qrDowngrade.rpc`，Google 发版只改配置。

---

## 4. 用法

```powershell
npm run selftest:qr        # 29 项：token/短链/RPC/分层决策/短信身份策略/RPC 外置
npm run selftest:qr:env    # 12 项：真浏览器 navigator + 请求头伪装与还原
npm run selftest:qr:e2e    # 17 项：L0 成功不碰浏览器 / L0 失败切 L1 / 环境完全还原

node scripts/qr-downgrade.js --email someone@gmail.com --keep
node scripts/qr-downgrade.js --attach 127.0.0.1:9222 --stage l0
node scripts/qr-downgrade.js --flow "https://g.co/verify/XXXX" --cookie "SID=..."
```

`--stage l0` 只走 HTTP 通道，`l1` 强制浏览器内，`auto` 默认。

---

## 5. 实现中踩到的坑

1. **`Page.addScriptToEvaluateOnNewDocument` 不先 `Page.enable` 就永不执行** —— `identifier` 照样返回 `"1"`，
   navigator 一动不动。`qr-downgrade-browser-selftest.js` 就是靠这条抓出来的。
2. **`context.request` 默认带桌面 UA** —— L0 的立身之本是「iPad UA + 无 CH-UA」，必须显式补 UA。
   （`httpHeaders()` 把这条契约写死在代码里。）
3. **`navigator` 补丁无法撤销** —— `defineProperty` 一旦在文档里生效就跟着文档活，
   `removeScript` + `setUserAgentOverride('')` 只影响后续文档。`restore()` 必须 reload 才算真还原
   （`reloadOnRestore=true`，可关）。
4. **`Target.setAutoAttach({waitForDebuggerOnStart:true})` 不配 `Runtime.runIfWaitingForDebugger` 会把 Worker 挂死** ——
   实测 Worker 直接读不到值。好在 CDP 的 UA override 本来就穿透 Worker，不需要 auto-attach。
5. **`findBeginUrl` 硬拼 `accounts.google.com`** 会让镜像/变体域名打偏，改为 `origin` 参数化。

---

## 6. 还没做的

1. **短信环节本身**：现在停在造好的短信页（`sms_required`）。填国家码 / 手机号 / 收码需要
   `account.phone` + 接码平台 API，落点在 `downgradeQr()` 返回后、`login.js` 的 `sms_required` 分支。
2. **Cloud Console IAP 变体**：扩展在 console 上先点 Cloud Shell 再点 `Verify`。
   要用这条流，在 `openMobileWindow` 的 `origins` 加 console 域，并复用那两步点击。
3. **真账号的 E1/E2/E3 复测**：本地 mock 只能证明编排正确，RPC 是否被 Google 接受要真账号验一次
   （`--stage l0` 一条命令即可）。

评估探针保留在 `scripts/_probe-ua-consistency.mjs`、`scripts/_probe-http-transport.mjs`，跑一次就知道结论。
