# Google 登录页选择器校准（实测）

> **实测时间**：2026-12-01 22:03–22:08（Asia/Shanghai，UTC+8）；快照时间戳 `2026-12-01T14:03:09Z`
> **浏览器**：Chrome **157.0.8103.81**（`channel: 'chrome'`，本机 `C:\Program Files\Google\Chrome\Application\chrome.exe`）
> **驱动**：playwright-core **1.65.1**（`chromium.launchPersistentContext`）
> **headless**：**是**（`headless: true`）
> **profile**：一次性临时目录 `%TEMP%\gsel-<hex>`，跑完即删（未使用用户真实 profile，未用 sidecar 模式）
> **locale / 时区**：`zh-CN` / `Asia/Shanghai`，viewport 1366×900
> **登录状态**：**无**。全程只发 GET。

---

## 1. 抓取范围与方法

### 1.1 声明：没有登录、没有提交凭据

- 没有输入任何账号或密码；
- 没有点击「下一步」；
- 没有触发短信 / 验证码 / TOTP；
- 没有访问任何登录后页面；
- 只做了 `GET` + 等 DOM 稳定 + 抓快照（唯一额外交互是 3 秒 `waitForTimeout`）。

5 个页面**均未**命中反自动化信号：

| 信号 | 结果 |
|---|---|
| URL 含 `/signin/rejected` | 0 次 |
| 页面文本/URL 含 `captcha`、`unusual traffic` | 0 次 |
| 文本含「此浏览器或应用可能不安全」/`This browser or app may not be secure` | 0 次 |
| `iframe[src*=recaptcha]` | 0 个 |

即：headless Chrome 157 + `--disable-blink-features=AutomationControlled` 在当前出口 IP 上**能拿到干净的登录表单**，没有被拒页、没有验证码。

### 1.2 抓取流程

对每个 URL：`goto(waitUntil: 'domcontentloaded', 60s)` → `waitForLoadState('load', 20s)` → `waitForFunction(控件出现 || readyState==='complete', 8s)` → `waitForTimeout(3000)` → 采集。

### 1.3 选择器探测方法（复刻 Playwright 语义，不是猜）

在**页面上下文内**用 `document.querySelectorAll` 逐条跑 `SEL` 的候选串：

- 纯 CSS 候选：直接 `querySelectorAll(sel)`；
- `:has-text("X")` 候选：拆成「基选择器 + 文本子串（不区分大小写）」，与 Playwright 的 `:has-text()` 语义一致；
- 可见性：`getBoundingClientRect()` 宽高 ≥1 且 `visibility/display/opacity` 正常 —— 与 `clickFirst/fillFirst` 里的 `loc.isVisible()` 判定同义；
- 每条候选记录 `count`（命中数）、`visibleCount`（可见命中数）、`sample`（前 3 个命中元素的完整属性）。

**判定口径**（本报告统一）：

| 判定 | 含义 |
|---|---|
| `HIT` | 该页命中 ≥1 个**可见**元素，且是**正确目标**控件 |
| `HIT(误命中)` | 命中可见元素，但**不是**该步骤的目标控件（文本兜底串串味） |
| `HIT(诱饵)` | 命中的是反自动填充的**隐藏**诱饵框（`aria-hidden="true"`） |
| `MISS` | 该页**有**这类控件，但候选串命中 0（选择器写错） |
| `UNVERIFIABLE` | 该页**根本没有**这个控件（密码框/TOTP 框要在提交邮箱后才出现），无法判定 |

### 1.4 一个必须记下来的事实：URL 形态被服务端改写

请求的 `…/signin/v2/identifier?…flowName=GlifWebSignIn` 在服务端被改写成：

```
https://accounts.google.com/v3/signin/identifier?…&flowName=WebLiteSignIn&dsh=S…:…
```

即 **v2 / GlifWebSignIn → v3 / WebLiteSignIn**。三处 `flowName` 的映射：

| 请求 | 最终 flowName |
|---|---|
| `/signin/v2/identifier?flowName=GlifWebSignIn` | `WebLiteSignIn` |
| `/signin`（裸入口） | `WebLiteSignIn` |
| `pay.google.com` 跳登录（带 `continue`+`followup`+`passive`） | `WebLiteSignIn` |
| 「创建账号」链接 `lifecycle/flows/signup` | `GlifWebSignIn`（未变） |

`dsh=S…:…` 是每次会话由 Google 注入的一次性参数；hidden `region` 实测为 **`SG`**（本机出口 IP 被判为新加坡），文案随之走简体中文 / `hl=zh-CN`。

---

## 2. 逐页结果

| # | 页面名 | 请求 URL | 最终 URL | `document.title` | 登录表单 |
|---|---|---|---|---|---|
| 1 | `signin-v2-identifier` | `accounts.google.com/signin/v2/identifier?hl=zh-CN&flowName=GlifWebSignIn&flowEntry=ServiceLogin&continue=https%3A%2F%2Fmyaccount.google.com%2F` | `accounts.google.com/v3/signin/identifier?continue=https://myaccount.google.com/&flowEntry=ServiceLogin&flowName=WebLiteSignIn&hl=zh-CN&dsh=S1295885787:…` | `登录 - Google 账号` | **有** |
| 2 | `signin-bare` | `accounts.google.com/signin` | `accounts.google.com/v3/signin/identifier?flowName=WebLiteSignIn&flowEntry=ServiceLogin&dsh=S-1742235506:…` | `登录 - Google 账号` | **有** |
| 3 | `myaccount` | `myaccount.google.com/` | **`www.google.com/account/about/?hl=zh-CN`** | `Google 账号` | **无**（宣传页） |
| 4 | `family-invite` | `families.google.com/family/invite` | `families.google.com/family/invite`（未跳转） | `Error 404 (未找到)!!1` | **无**（404） |
| 5 | `pay-settings` | `pay.google.com/gp/w/u/0/home/settings` | `accounts.google.com/v3/signin/identifier?continue=https://pay.google.com/gp/w/u/0/home/settings&followup=…&osid=1&passive=1209600&flowName=WebLiteSignIn&dsh=S439831178:…` | `登录 - Google 账号` | **有** |
| 6 | `family-root`（补充） | `families.google.com/` | `families.google/` → **`families.google/families/`** | `Google Family Group - Stay Connected with a Family Account` | **无**（营销页） |

### 2.1 页面 1 / 2 / 5：同一套 DOM（8 input / 1 button / 2 form）

三页的控件表**逐字节一致**（只有 `continue`/`followup`/`dsh` 不同）：

| 角色 | 标签 | 属性 | 可见 |
|---|---|---|---|
| 邮箱输入 | `input` | `type=text` `name=identifier` `id=identifierId` `jsname=Ufn6O` `autocomplete=username` `autocapitalize=none` `dir=ltr` `autofocus` | ✅ |
| 反自动填充诱饵 | `input` | `type=password` `name=hiddenPassword` `jsname=RHeR4d` `aria-hidden=true` `tabindex=-1` `spellcheck=false` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=usi` `value=S…:…` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=domain` `value=""` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=region` `value=SG` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=""` `id=fidoUserHandle` `jsname=duMqid` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=bgresponse` `id=bgresponse` `value=js_disabled` `style=display:none` | ❌ |
| 隐藏 | `input` | `type=hidden` `name=at` `value=AAlq…` | ❌ |
| 主按钮 | `button` | `name=action` `value=1` `id=identifierNext` `jsname=Njthtb` `class="JnOM6e TrZEUc Pbg5uc rDisVe"`，**无 `type` 属性**，文本「下一步」 | ✅ |
| 表单 | `form` | `action=/v3/signin/identifier?continue=…&flowName=WebLiteSignIn&hl=zh-CN` `method=POST` `novalidate` `class=dWbYgb` | — |
| 表单（空壳） | `form` | 无 action、无 method（`autocomplete="off"`），页面里第二个 `form` | — |

页面 1 的分叉链接（`a[href]` 过滤 `signin|challenge|family|payments`）：

| href | 文本 |
|---|---|
| `/signin/usernamerecovery?…` | 忘记了邮箱？ |
| `/lifecycle/flows/signup?…&flowEntry=SignUp&flowName=GlifWebSignIn&hl=zh-CN` | 创建账号 |
| `https://support.google.com/accounts?p=signin_privatebrowsing&hl=zh-CN` | 详细了解如何使用访客模式 |

> 观察：`link` 里**没有** `challenge/*`；当前步骤不会自曝下一步 URL。`#identifierNext` 自身即 `<button>` —— 这是本轮最关键的 DOM 结构变化。
> 另一处可持续观察点：`bgresponse` 首帧值为 `js_disabled`（快照时点，未跟踪后续是否被 JS 改写）。对指纹判定有意义，但**不属于选择器问题**。

### 2.2 页面 3：`myaccount.google.com` 不会「跳登录页」

- 最终落在 `www.google.com/account/about/?hl=zh-CN`（账号产品**宣传页**），title `Google 账号`；
- `input` = **0**，`button` = 7（全部不可见，`aria-label="Open the navigation drawer"` 等），`form` = **0**，登录表单 = **无**。

> 影响：任何「访问 myaccount → 看是否跳到 accounts.google.com → 判定未登录」的写法，在未登录态下拿到的是宣传页而不是登录页。`classify()` 里 `host=myaccount.google.com ⇒ logged_in` 这条也拿不到样本（请求根本没停在 myaccount 域名上）。

### 2.3 页面 4：家庭邀请路径已 404

- `families.google.com/family/invite` → **HTTP 404**，title `Error 404 (未找到)!!1`，`input`/`button`/`form` 全为 0；
- 补充抓 `families.google.com/` → 301 到 **`families.google/families/`**（注意是 `families.google`，不是 `.com`），营销页，`input`=0；
- 页面上的入口是 **`https://myaccount.google.com/family/create`**（"Create a family group" / "Get started"），该地址需要登录态。

> 影响：家庭流程若从 `families.google.com/family/invite` 起步，第一步就落在 404 页面上。

### 2.4 页面 5：支付设置确实跳登录，且带 `passive`/`osid`

`continue` + `followup` + `osid=1` + `passive=1209600` 都被带进登录 URL，DOM 与页面 1 完全同构 —— **支付链路没有独立的选择器需求**，登录环节和普通登录一样。

---

## 3. SEL 校准表

> 评估页：登录首页（页面 1/2/5，三页结论一致）。每条 HIT 均已在同页 JSON 的 `inputs`/`buttons` 里复核到对应元素（见 `_verify.txt`，18/18 PASS）。

| 组 | 候选串 | 命中？ | 命中的元素（type/id/name/jsname） | 备注 |
|---|---|---|---|---|
| `emailInput` | `input[type="email"]` | **MISS** | — | 真实输入框是 **`type="text"`**，不是 `email`。首选候选必然白跑 |
| `emailInput` | `#identifierId` | **HIT** | `input` / `identifierId` / `identifier` / `Ufn6O`（`type=text`，`autocomplete=username`，可见） | 唯一稳定首选 |
| `emailInput` | `input[name="identifier"]` | **HIT** | 同上 | 与上一条等价，安全冗余 |
| `emailNext` | `#identifierNext button` | **MISS** | — | `#identifierNext` **自身就是 `<button>`**（`name=action value=1 jsname=Njthtb`），内部没有 `button` 子节点。结构性失效 |
| `emailNext` | `#identifierNext` | **HIT** | `button` / `identifierNext` / `action` / `Njthtb`，文本「下一步」 | 应升为首选 |
| `emailNext` | `button:has-text("下一步")` | **HIT** | 同上（`identifierNext`） | 当前页只有 1 个 button，安全；但后续步骤会串味（见 `passwordNext`） |
| `emailNext` | `button:has-text("Next")` | **MISS** | — | zh-CN 页面无英文按钮文案（`hl=zh-CN` 决定） |
| `passwordInput` | `input[type="password"]:not([aria-hidden="true"])` | **UNVERIFIABLE** | 0 命中 | 首页唯一 password 是诱饵 `hiddenPassword`（`aria-hidden="true"`），被本条**正确排除**。设计意图正确，密码页未验证 |
| `passwordInput` | `#password input[name="Passwd"]` | **UNVERIFIABLE** | — | 首页无 `#password`、无 `Passwd`（909 KB DOM 中 `Passwd` 出现 0 次） |
| `passwordInput` | `input[name="Passwd"]` | **UNVERIFIABLE** | — | 同上 |
| `passwordInput` | `input[type="password"]` | **HIT(诱饵)** | `input` / — / `hiddenPassword` / `RHeR4d`（`aria-hidden=true`，不可见） | 只命中隐藏诱饵，**不能用来填密码** |
| `passwordNext` | `#passwordNext button` | **UNVERIFIABLE** | — | 密码页未到达。按同结构证据（`identifierNext` 是 button 本身），`X button` 形态大概率同样 MISS |
| `passwordNext` | `#passwordNext` | **UNVERIFIABLE** | — | 密码页未到达 |
| `passwordNext` | `button:has-text("下一步")` | **HIT(误命中)** | `button#identifierNext`（不是 passwordNext） | **危险**：在首页会点到「下一步」提交邮箱 |
| `passwordNext` | `button:has-text("Next")` | **MISS** | — | zh-CN 页面无英文文案 |
| `totpInput` | `input[name="totpPin"]` | **UNVERIFIABLE** | — | TOTP 页未到达；首页 128,670 B 内联 JS 中 `totpPin` 出现 **0** 次（只证明本步不引用） |
| `totpInput` | `#totpPin` | **UNVERIFIABLE** | — | 同上 |
| `totpInput` | `input[id="idvPin"]` | **UNVERIFIABLE** | — | `idvPin` 在首页 DOM/内联 JS 中出现 **0** 次 |
| `totpInput` | `input[aria-label*="验证码"]` | **UNVERIFIABLE** | — | 首页可见元素的 `aria-label` 只有 4 个，且全是「（外部链接，在新窗口中打开）」类帮助链接文案 |
| `totpInput` | `input[aria-label*="code" i]` | **UNVERIFIABLE** | — | 同上 |
| `totpInput` | `input[type="tel"]` | **UNVERIFIABLE** | — | 首页无 `type=tel` |
| `totpNext` | `#totpNext button` | **UNVERIFIABLE** | — | TOTP 页未到达；结构风险同 `#identifierNext button` |
| `totpNext` | `#totpNext` | **UNVERIFIABLE** | — | 同上 |
| `totpNext` | `button:has-text("下一步")` | **HIT(误命中)** | `button#identifierNext` | 同 `passwordNext` 的串味问题 |
| `totpNext` | `button:has-text("Next")` | **MISS** | — | zh-CN 页面 |
| `totpNext` | `button:has-text("验证")` | **MISS** | — | 首页唯一 button 文本是「下一步」，不含「验证」 |
| `accountTile` | `div[data-identifier]` | **UNVERIFIABLE** | — | 账号选择页需已有会话；`data-identifier` 在 909,343 B DOM 中出现 **0** 次 |
| `accountTile` | `li[data-identifier]` | **UNVERIFIABLE** | — | 同上 |
| `accountTile` | `div[jsname="PLP4Pd"]` | **UNVERIFIABLE** | — | `PLP4Pd` 出现 **0** 次（对比：`V67aGc` 106 次、`LgbsSe` 593 次、`Njthtb` 2 次） |

### 3.1 计数（29 条候选，按登录首页判定）

| 判定 | 数量 | 分布 |
|---|---|---|
| **HIT** | **4** | `emailInput` ×2（`#identifierId`、`input[name="identifier"]`）、`emailNext` ×2（`#identifierNext`、`button:has-text("下一步")`） |
| **MISS** | **6** | `input[type="email"]`、`#identifierNext button`、`button:has-text("Next")`（emailNext/passwordNext/totpNext 各 1）、`button:has-text("验证")` |
| **UNVERIFIABLE** | **16** | `passwordInput` ×4、`passwordNext` ×2、`totpInput` ×6、`totpNext` ×2、`accountTile` ×3 |
| **HIT(误命中)** | **2** | `passwordNext`/`totpNext` 里的 `button:has-text("下一步")` —— 都指向 `identifierNext` |
| **HIT(诱饵)** | **1** | `input[type="password"]` —— 只命中 `aria-hidden` 的 `hiddenPassword` |
| 合计 | **29** | 4 + 6 + 16 + 2 + 1 = 29 |

### 3.2 逐页一致性

`signin-v2-identifier` / `signin-bare` / `pay-settings` 三页的 29 条判定**完全一致**（每页 6 条可见命中，共 18 条 HIT 实例，复核 18/18 PASS）。`myaccount`（宣传页）与 `family-invite`（404）**全部 0 命中** —— 这两页没有登录控件，命中 0 属正常，不构成选择器缺陷。

---

## 4. NEEDLE 文案校准表

> 方法：`document.body.innerText` 小写化后做子串匹配（与 `common.js:hasText()` / `login.js:classify()` 的 `low.includes(...)` 同义）。

### 4.1 登录首页（页面 1/2/5）

**43 条全部 MISS** —— 首页只显示「请使用您的 Google 账号登录。…」「邮箱或电话号码」「下一步」「创建账号」等常态文案，没有任何错误/风控/验证文案。这是正确状态，不是缺陷。

### 4.2 误命中风险（在页面 3 的营销页上实测到）

| NEEDLE 组 | 串 | 页面 3（`www.google.com/account/about`） | 上下文 |
|---|---|---|---|
| `verify` | **安全检查** | **HIT（误命中）** | 「…内置了强大的保护措施和工具，例如**安全检查**和 Google 密码管理工具…」 |
| `suspicious` | **可疑活动** | **HIT（误命中）** | 「…个性化的安全通知可以提醒您注意**可疑活动**和恶意网站。」 |

后果（只报事实，不改代码）：`classify()` 的判定顺序是 `badPassword → noAccount → suspended → blocked → captcha → verify`，因此只要落在该营销页，`NEEDLE.verify` 里的「安全检查」会直接把它判成 **`needs_verification`**。而这一页其实是「未登录」的一种终态（见 2.2）。

### 4.3 逐串结果

| 组 | 串 | 登录首页 | 说明 |
|---|---|---|---|
| `badPassword` | 密码不正确 / 您输入的密码不正确 / Wrong password / Incorrect password / 密码错误 | MISS ×5 | 需密码页，未到达 |
| `noAccount` | 找不到您的 Google 账号 / 找不到该 Google 账号 / Couldn't find your Google Account / 输入有效的电子邮件 | MISS ×4 | 需提交邮箱，未做 |
| `blocked` | 此浏览器或应用可能不安全 / This browser or app may not be secure / 无法验证此浏览器 / Couldn't sign you in / 无法让您登录 | MISS ×5 | 本次**没有**被拦（这是好消息：抓取环境干净） |
| `suspended` | 您的账号已停用 / Account disabled / 账号已被停用 / 您的账号已被暂停 | MISS ×4 | 需登录后才知道 |
| `suspicious` | 异常活动 / unusual activity / 可疑活动 / 为了帮助保护您的账号 | MISS ×4 | 营销页误命中「可疑活动」；且 `classify()` **未使用**该组 |
| `verify` | 确认是您本人 / Verify it / Verify it's you / 使用您的手机 / 检查您的手机 / 两步验证 / 2-Step Verification / 输入您收到的验证码 / 安全检查 / Security check | MISS ×10 | 营销页误命中「安全检查」→ 误判 `needs_verification` |
| `captcha` | 输入您看到的字符 / unusual traffic / 异常流量 / 不是机器人 / reCAPTCHA / 确认您不是机器人 | MISS ×6 | 本次未触发验证码 |
| `otpPage` | 身份验证器 / Authenticator / 输入验证码 / Enter the code / 获取验证码 | MISS ×5 | 需 TOTP 页；`classify()` **未使用**该组 |

**英文串的说明**：`hl=zh-CN` 下页面无英文文案，所以 `Wrong password` / `Next` / `Verify it` 等一律 MISS。这**不代表**这些串错，而是**本次未采样英文界面**——它们的有效性在本次校准中属于「未验证」。默认流程若固定 `hl=zh-CN`，英文串是纯冗余（不会命中，只是浪费一次 `includes`）。

---

## 5. 硬伤清单

### 5.1 登录首页「一个（正确目标）候选都没命中」的 SEL 组

| SEL 组 | 首页命中 | 性质 |
|---|---|---|
| `passwordInput` | 0 个正确目标（仅 1 个隐藏诱饵） | **合理**：密码框在提交邮箱后才出现 |
| `passwordNext` | 0 个正确目标（`#passwordNext` 两条无元素；1 条误命中 `identifierNext`） | **待验证 + 结构风险** |
| `totpInput` | **0/6** | **零证据**：6 条候选在可达页面上全灭，且本步 DOM/内联 JS 完全不引用 `totpPin`/`idvPin` |
| `totpNext` | 0 个正确目标（2 条无元素、1 条误命中、2 条文案 MISS） | 同 `totpInput` |
| `accountTile` | **0/3** | **零证据**：`data-identifier`、`PLP4Pd` 在 909 KB DOM 中出现 0 次 |

> 结论：**能真正导致「必然失败」的，是 `totpInput` 与 `accountTile` 这两组**——它们不是「控件不在这页」，而是**在该页/该步应该出现的地方，候选串连一次出现记录都没有**（含 `jsname` 静态扫描）。密码页那两组只是被登录态挡住，性质不同。
> `emailInput` / `emailNext` 在首页**有命中**，可以跑通，不是硬伤；但见 5.2。

### 5.2 会让每一步都多一次无效等待的「结构过时」候选

| 位置 | 候选串 | 问题 |
|---|---|---|
| `emailInput[0]` | `input[type="email"]` | 真实控件 `type="text"`；`fillFirst` 会先试这一条（默认 10s 轮询里每轮都白试一次） |
| `emailNext[0]` | `#identifierNext button` | `#identifierNext` 已是 `<button>`；这条**永远** 0 命中 |
| `passwordNext[0]` | `#passwordNext button` | 同一结构假设，密码页大概率同样 0 命中（未验证，但结构证据一致） |
| `totpNext[0]` | `#totpNext button` | 同上 |

### 5.3 误命中（比 MISS 更危险）

- `passwordNext[2]` 与 `totpNext[2]` 都是 `button:has-text("下一步")`，在登录首页**都命中 `#identifierNext`**。若在错误步骤调用（例如 TOTP 判定没生效、DOM 还没换页），会直接把当前页的「下一步」点掉 —— 表现为「莫名其妙地提交了一次邮箱/密码」，排查时极难定位。

### 5.4 恒为死候选

- `button:has-text("Next")`（`emailNext` / `passwordNext` / `totpNext` 各一条）：流程固定 `hl=zh-CN`，该串 0 命中。
- `button:has-text("验证")`（`totpNext`）：首页 button 文本仅「下一步」；这一条在 TOTP 页是否命中未知（TOTP 页按钮文案可能是「下一步」而不是「验证」）。

### 5.5 关于 `:not([aria-hidden="true"])` 的正确性（值得肯定）

`passwordInput[0]` 的排除逻辑**是对的**：首页唯一的 `input[type=password]` 就是 `name="hiddenPassword" aria-hidden="true"`，这条候选正确地返回 0，而裸的 `input[type="password"]` 会命中这个诱饵。**不要删这两条的顺序**——一旦把裸选择器放到前面，就可能往诱饵框里打字。

---

## 6. 建议的候选串

### 6.1 已验证存在（可直接用，来自本次实测属性）

| 建议候选 | 替换/新增 | 来源（页面 → 元素属性） |
|---|---|---|
| `input[autocomplete="username"]` | 新增到 `emailInput` **最前**，或直接顶掉 `input[type="email"]` | 页面 1 → `input#identifierId[autocomplete="username"]`（实测可见） |
| `#identifierId` / `input[name="identifier"]` | 保留（现状已对） | 页面 1 → `input@id` / `@name` |
| `#identifierNext` | 升为 `emailNext[0]` | 页面 1 → `button#identifierNext[name="action"][value="1"][jsname="Njthtb"]` |
| `button[jsname="Njthtb"]` | 新增为 `emailNext` 兜底 | 同上 → `button@jsname="Njthtb"`（909 KB DOM 中出现 2 次，唯一可见的就是主按钮） |
| `button[name="action"][value="1"]` | 可选兜底 | 同上 → `button@name=action @value=1`。注意该 button **无 `type` 属性**，所以 `button[type="submit"]` 这类写法会 MISS |

### 6.2 结构性修正（不是加串，是改形态）

- 把 `#identifierNext button`、`#passwordNext button`、`#totpNext button` 这三条 **`X button` 形态**删掉或改为 `X`（`#identifierNext` 已实测是 `<button>` 本身）。若要保留「兼容老 DOM」的意图，应把 `X` 放在前面、`X button` 放在最后。
- 把「纯文案」候选（`button:has-text("下一步")`）从**跨步骤共用**改成**按步骤隔离**：只在当前步骤的 id 候选全落空时才试，且试之前先确认目标步骤的输入框在场（例如 TOTP 提交前先确认 `totpInput` 有命中），否则会点错按钮（5.3）。

### 6.3 需要在目标页实测后才能定的（**本次无证据，别当结论**）

| 场景 | 待验证候选 | 为什么现在不能定 |
|---|---|---|
| 密码页 | `input[type="password"]:not([aria-hidden="true"])`、`input[name="Passwd"]`、`input[jsname="V67aGc"]` | `/v3/signin/challenge/pwd` 未登录直达被 302 回 identifier（见 7.1）；`V67aGc` 在首页只出现在 JS 字符串里（106 次），**页面上没有任何元素带这个 `jsname`** |
| TOTP 页 | `input[autocomplete="one-time-code"]`、`input[inputmode="numeric"]`、`input[name="totpPin"]` | 全部零证据；`autocomplete="one-time-code"` 是常见约定，但本次没有 TOTP 页可测 |
| 账号选择页 | `div[data-identifier]`、`div[jsname="PLP4Pd"]` | `data-identifier` / `PLP4Pd` 在可达页面出现 0 次，等于没有依据 |

> 建议做法（不改代码，只给流程）：在 TOTP/密码步骤落盘 `dumpDom()` 后，**先跑一次本目录的探测脚本**（`crawl.mjs` 里 `inPageCollect` 可直接复用），拿到真实 `id/name/jsname` 再定候选，不要继续凭记忆补串。

---

## 7. 无法验证的部分

### 7.1 未登录直达的实测结果（证明「必须登录态才能到」）

| 探测 | 请求 | 最终落点 | 结论 |
|---|---|---|---|
| 密码页 | `/v3/signin/challenge/pwd?flowName=WebLiteSignIn&…` | `302 → /v3/signin/identifier?…&dsh=…` | 无 flow 状态拿不到密码页 |
| 密码页（Glif） | `/v3/signin/challenge/pwd?flowName=GlifWebSignIn&…` | 同上，且被改写为 `WebLiteSignIn` | 同上 |
| TOTP 页 | `/v3/signin/challenge/totp?flowName=WebLiteSignIn&…` | `302 → /v3/signin/identifier` | 拿不到 TOTP 页 |
| 账号选择 | `/v3/signin/accountchooser?…` | `302 → /v3/signin/identifier` | 无会话不出账号磁贴 |
| 注册密码步 | `/lifecycle/steps/signup/{name,password,username}?…` | `→ lifecycle/steps/signup/unknownerror`，0 input | 缺 `TL`/flow token |

### 7.2 因此本次无法判定的清单

1. **密码页**：`#password`、`input[name="Passwd"]`、`#passwordNext`、`#passwordNext button` —— 全部 `UNVERIFIABLE`。需要「提交真实邮箱 → 进入 `challenge/pwd`」才能验证。
2. **TOTP 页**：`totpInput` 全部 6 条、`totpNext` 全部 5 条 —— `UNVERIFIABLE`。需要「真实账号 + 2FA」。
3. **账号选择页**：`accountTile` 全部 3 条 —— `UNVERIFIABLE`。
4. **家庭邀请页**：`families.google.com/family/invite` 已 404；真实入口 `myaccount.google.com/family/create` 要登录。家庭流程的页面结构与文案本次一条都没采到。
5. **支付设置页**：跳登录后不可达，登录之后的支付设置 DOM 本次未采集。
6. **英文界面**：未采样 `hl=en`，所有英文 NEEDLE/`has-text("Next")` 无法判定。
7. **其它 region**：本次出口被判定 `region=SG`，文案为简体中文；`region=CN/US` 等是否有文案或控件差异，未采样。

### 7.3 产物与复核

| 文件 | 字节数 |
|---|---|
| `signin-v2-identifier.json` / `.html` | 见附录 A |
| `signin-bare.json` / `.html` | 见附录 A |
| `myaccount.json` / `.html` | 见附录 A |
| `family-invite.json` / `.html` | 见附录 A |
| `pay-settings.json` / `.html` | 见附录 A |
| `family-root.json` / `.html`（补充第 6 页） | 见附录 A |
| `_extra.json`（family 入口 + challenge 跳转 + JS token 扫描） | 见附录 A |
| `_extra2.json`（内联 JS token 清点 + jsname 清单 + 注册步探测） | 见附录 A |
| `_verify.txt`（HIT 复核：18 PASS / 0 FAIL） | 见附录 A |

---

## 附录 A：抓取产物清单（本次实测字节数）

| 文件 | 字节 |
|---|---|
| `docs/google-dom/signin-v2-identifier.json` | 16041 |
| `docs/google-dom/signin-v2-identifier.html` | 2409 |
| `docs/google-dom/signin-bare.json` | 15625 |
| `docs/google-dom/signin-bare.html` | 2222 |
| `docs/google-dom/myaccount.json` | 13208 |
| `docs/google-dom/myaccount.html` | 8845 |
| `docs/google-dom/family-invite.json` | 8425 |
| `docs/google-dom/family-invite.html` | 124 |
| `docs/google-dom/pay-settings.json` | 16376 |
| `docs/google-dom/pay-settings.html` | 2529 |
| `docs/google-dom/family-root.json` | 3518 |
| `docs/google-dom/family-root.html` | 15997 |
| `docs/google-dom/_extra.json` | 17072 |
| `docs/google-dom/_extra2.json` | 6388 |
| `docs/google-dom/_verify.txt` | 2511 |
| `docs/GOOGLE-SELECTORS.md`（本报告） | 28633 |

骨架 HTML 体积远小于 200 KB 上限（最大 `family-root.html` 15997 B）——因为登录页真正的体量在**内联 JS**（identifier 页 DOM 909,343 B，其中内联脚本 128,670 B），骨架按要求只保留 `form/input/button/a[role=button]` 的标签与属性。

## 附录 B：复现命令

```powershell
cd "C:\Users\11818\Documents\ChatGPT\gugugaga"
node docs\google-dom\crawl.mjs      # 5 页主抓取（含逐条 SEL/NEEDLE 探测）
node docs\google-dom\probe2.mjs     # family 真实入口 + challenge 未登录跳转 + JS token 扫描
node docs\google-dom\probe3.mjs     # 内联 JS token 清点 + jsname 清单 + 注册步探测
node docs\google-dom\verify.cjs     # HIT 与 JSON 元素交叉复核
```

三个抓取脚本都自建 `%TEMP%\gsel-<hex>` 临时 profile 并在结束时 `rmSync` 删除，未触碰用户真实浏览器 profile。

**只读声明**：本次校准**没有修改任何代码**。`src/google/login.js`（`SEL`/`NEEDLE` 来源）最后修改时间为 `2026-12-01 21:59:33`，早于本次抓取（22:02），即校准对象就是当前仓库里的版本。收尾检查：无 `chrome.exe` 的命令行含 `gsel-`，`%TEMP%` 下无 `gsel-*` 残留目录。

## 附录 C：jsname 清单（登录首页，来自 `_extra2.json`）

页面上**实际带 `jsname` 属性的元素**只有这些：

```
Cuz2Ue, DH6Rkf, DhK0U, JFyozc, JIbuQc, MZArnb, Njthtb, OZNMeb, QkNstf,
RHeR4d, Ufn6O, VdSJob, ZVfTqd, bN97Pc, dWPKW, duMqid, h9d3hd, k77Iif,
paFcre, r4nke, rEuO1b, rfCUpd, tJHJj, xdJtEf
```

关键三个：`Ufn6O` = 邮箱输入框、`Njthtb` = 主按钮、`RHeR4d` = 隐藏密码诱饵。
`V67aGc`（106 次）与 `LgbsSe`（593 次）只出现在内联 JS 字符串里，**当前页面没有任何元素带这两个 `jsname`** —— 用 `[jsname="V67aGc"]` 定位会 0 命中。
