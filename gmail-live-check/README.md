# 2fa.fun / check-gmail-live.html 技术拆解 + 本地复刻

> 全部结论来自 2026-12-01 对线上的实测（抓页面、抓 JS、直接打接口），不是猜的。
> 复刻代码在同目录，`python server.py` 就能跑起来。

---

## 一、实测到了什么

### 1. 页面结构

三层：静态 HTML（Tailwind CDN，纯前端渲染）+ 一个 `static/js/fbtools-live-check.js`（业务逻辑）+ 一个 PHP 聚合接口。

```
check-gmail-live.html
 ├─ static/js/fbtools-live-check.js   ← 分批 / 去重 / 分桶 / 重试 / 429 退避，全在这里
 ├─ static/js/account-identifiers.js  ← 输入归一化（卡密整行 → 邮箱）
 └─ static/js/fbtools-page.js         ← 只干一件事：指定 endpoint
        endpoint: 'fbtools-check-api.php'
```

### 2. 接口协议（核心）

```
POST https://2fa.fun/fbtools-check-api.php
Content-Type: application/json

{"platform":"Gmail","usernames":["john@gmail.com","a@gmail.com"],"fresh":false}
```

响应是 **NDJSON 流**（`Content-Type: application/x-ndjson`，`Transfer-Encoding: chunked`），边算边吐：

```json
{"type":"start","success":true,"platform":"Gmail","total":2}
{"type":"result","index":1,"platform":"Gmail","username":"john@gmail.com","success":true,
 "live":true,"from_cache":false,"pending":false,"retry_after":0,
 "reason":"fbt_valid","http_code":0,"errno":0,"error":""}
{"type":"result","index":2,"platform":"Gmail","username":"a@gmail.com","success":true,
 "live":false,"from_cache":false,"pending":false,"retry_after":0,
 "reason":"fbt_invalid","http_code":0,"errno":0,"error":""}
{"type":"end","success":true,"platform":"Gmail","total":2,"upstream_complete":true,"pending":0,"retry_after":0}
```

响应头暴露了架构：

```
x-social-check-provider: fbtools      ← 真正的检测是上游 API 做的
x-tools-release: 2fafun-tools-r1-20261128
Server: cloudflare / cf-cache-status: DYNAMIC
```

`reason` 只有 `fbt_valid` / `fbt_invalid` 两种，`http_code`/`errno` 是上游透传的错误位 —— 说明这站自己不做检测，是**上游查活服务的二次封装**（额度 + 缓存 + 分批 + 统一协议）。

### 3. 前端硬约束（复刻时照抄）

| 项 | 值 | 出处 |
|---|---|---|
| 单请求上限 | **100 个** | 实测超出返回「每批须包含 1 至 100 个有效标识」 |
| 前端总量 | 5000 行，自己切成 50 个请求 | 前端 `next.length > 5000` |
| 分批 | 100 条/请求 | `offset += 100` |
| 支持平台 | 只有 `Gmail` / `Instagram` / `X`，大小写敏感 | 实测 `Twitter`/`Facebook`/`gmail` 全部「不支持的检测平台」 |
| 大小写 | 服务端拒大写 | 实测 `JOHN@GMAIL.COM` → 「请在页面输入有效用户名或 Gmail 地址」，前端自己会 lower |
| 限流 | 429 + `Retry-After`，超 120 秒或退避 3 次就整批判「未知」 | 前端退避逻辑 |
| 单条限流 | `pending:true` + `retry_after`，前端 sleep 后只重发这些 | 同上 |
| 缓存 | `from_cache` 字段存在，但匿名请求实测恒为 `false` | 请求字段 + 实测 |
| 错误形状 | `{"type":"error","success":false,"message":"中文文案"}`，HTTP 200 | 实测 |
| 输入归一化 | 按 `|｜:：空格` 和连续 `-` 切，取第一段；`xxx@gmail.com:密码` 这种卡密整行也能正确取出邮箱 | `identifier()` |
| 只收 gmail | 前端 `/^[A-Za-z0-9.+_-]{1,64}@gmail\.com$/` 再 lower；服务端另行小写严格校验 | 同上 |

### 4. 实测判定（这是最关键的一条）

```
john@gmail.com      -> live: true    (fbt_valid)
a@gmail.com         -> live: false   (fbt_invalid)
support@gmail.com   -> live: false
xq7z3v9k2m5...@gmail.com -> live: false
```

`john@gmail.com` 是真实存在的账号，随机串和未注册的短名全是 invalid。
**这证明它判的是「地址存在不存在」，不是「密码对不对」。** 页脚那句
「不保证登录或其他功能可用」也是同一个意思。

---

## 二、判定原理

### 为什么「地址存在」≈「账号存在」

Gmail 的地址**注册后永不复用**，注销了也不会重新放出来。所以「这个地址能投递」就等于「这个地址被人注册过」。这就是整类「Gmail 查活」的地基。

### 主力手法：SMTP RCPT TO

直连 `gmail-smtp-in.l.google.com:25`，走到 `RCPT TO` 这一步 Google 就必须回答地址能不能投：

```
220 mx.google.com ESMTP ...
EHLO checker.example.com
250-mx.google.com at your service
MAIL FROM:<probe@yourdomain.com>
250 2.1.0 OK
RCPT TO:<john@gmail.com>
250 2.1.5 OK                                          ← 存在
RCPT TO:<xq7z3v9k2m5n8p1w4r6t@gmail.com>
550-5.1.1 The email account that you tried to reach does not exist.   ← 不存在
```

优点：不用登录、不用 cookie、不用代理池里的住宅 IP、一条 TCP 连接能连发几十个 RCPT，5000 条几分钟跑完，成本几乎为零。这就是为什么这类站敢免费给你查 5000 条。

**判定映射（写代码时最容易错的地方）：**

| 返回 | 判定 | 说明 |
|---|---|---|
| `250 / 251` | **live** | 可投递 |
| `550 / 551 / 553` 且含 `5.1.1` | **dead** | 地址不存在 |
| 其它 5xx（尤其 `5.7.1`） | **unknown** | IP 信誉/反垃圾拦截，**绝不能判失效**，否则整批全错 |
| `450 / 451 / 452` | **unknown** | 灰名单、限流，退避重试 |
| `421` | **unknown** | 明确限速，换 IP / 换连接 |
| 连不上 / 超时 | **unknown** | 网络问题 |

原站把「无法确认、限流、网络异常」统一归到「未知」并且明确写「不判为失效」，就是这个原因。

### 其它实现路线对比

| 方法 | 端点 | 判定信号 | 速度 | 结论 |
|---|---|---|---|---|
| **SMTP RCPT TO** | `gmail-smtp-in.l.google.com:25` | `250` / `550 5.1.1` | 0.2–1s/条，一连接 40 条 | **本站在用的就是这类**，唯一能批量免费跑的 |
| IMAP AUTH | `imap.gmail.com:993` | `OK` / `NO [AUTHENTICATIONFAILED]` | ~1s | 这是**验密码**，不是查活；现代账号基本强制 App Password + 2FA，命中率极低 |
| POP3 | `pop.gmail.com:995` | `+OK` / `-ERR` | ~1s | 同上，且更容易被拦 |
| 网页登录流 | `accounts.google.com` | 出现密码框 = 存在；「找不到您的 Google 账号」= 不存在 | 3–8s | 反自动化极强，要真浏览器 + 好代理，只适合小批量 |
| `gxlu` cookie | `mail.google.com/mail/gxlu?email=` | 有 `COMPASS` cookie = 存在 | 最快 | **已失效**：实测一律 `204 No Content` 无 cookie，连存在的 `john@gmail.com` 也不给 |
| `usernamerecovery` | `accounts.google.com/signin/v2/usernamerecovery?identifier=` | HTML 文案 | 快 | **已失效**：判定改成前端 XHR 了，GET 带 identifier 对存在/不存在返回同一份 5477 字节 HTML |

后面两个我这次都实测过，确实已经不能用了 —— 网上很多「Gmail 查活脚本」还停在 `gxlu` 那一代，跑出来全是失效。

---

## 三、整体架构

```
浏览器（静态页 + 纯 JS）
   │  POST JSON，100 条/批
   ▼
自家聚合层（PHP，Cloudflare 后面）
   ├─ 输入归一化 / 去重 / 只放行 @gmail.com
   ├─ 按 IP 每日额度，超了 429 + Retry-After
   ├─ 结果缓存（from_cache），命中就不打上游
   ├─ 上游返回 → 统一成 start/result/end 的 NDJSON 边算边吐
   └─ 单条 pending 透传，让前端自己退避重试
   ▼
上游查活池（"fbtools"）
   └─ 一批 25 端口开放的机器 + IP 池，跑 SMTP RCPT，把结果回吐
```

为什么必须拆成两层：

1. **25 端口**：大厂云（AWS/GCP/阿里云/腾讯云）默认全封 25 出站，能跑 RCPT 的只有小 VPS / 住宅线路 / 自建中转。这层放自己的 PHP 主机上跑不了。
2. **IP 池**：Gmail 对单 IP 的 RCPT 有软阈值，超了就 `421`，必须换 IP。所以「额度」本质上是 IP 资源的额度，不是算力的额度。
3. **缓存**：同一批卡密会被反复查，`from_cache` 能省掉绝大部分上游调用。

---

## 四、本地复刻（同目录代码）

| 文件 | 作用 |
|---|---|
| `engine.py` | 检测引擎：一条 TCP 连接连发多个 RCPT、MX 轮换、`421` 重连、只有 `5.1.1` 判 dead、可绑定源 IP |
| `server.py` | 聚合层：复刻原站协议（NDJSON 流 / 100 批 / 缓存 / 额度 / 429 / pending），stdlib，无第三方依赖 |
| `index.html` | 前端：复刻输入归一化、分桶渲染、进度、停止、重试未知、复制 |
| `smtp_rcpt_probe.py` | 单条探针，用来手工验证某一个地址 |
| `screenshot.png` | 跑起来的界面 |

### 跑法

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga\gmail-live-check

# 1) demo 模式（不出网，验证整条链路：分批/流式/缓存/分桶）
python server.py
# → http://127.0.0.1:8800/

# 2) 真实模式（需要 25 端口出口，见下文）
$env:CHECKER_DEMO=0
$env:CHECKER_HELO="checker.yourdomain.com"
$env:CHECKER_FROM="probe@yourdomain.com"
$env:CHECKER_WORKERS=8
python server.py
```

### 直接打接口

```powershell
$body = @{ platform='Gmail'; usernames=@('john@gmail.com','a@gmail.com'); fresh=$true } | ConvertTo-Json -Compress
curl.exe -s -H 'Content-Type: application/json' -X POST --data-binary $body http://127.0.0.1:8800/api/check
```

### 单条探针

```powershell
python smtp_rcpt_probe.py john@gmail.com a@gmail.com
```

---

## 五、真实探测跑起来的前提（踩坑清单）

1. **25 端口出口**。本机（国内宽带）实测：`connect()` 能成功但 banner 是空的 —— GFW 在握手后注入 RST，等于被封。必须换境外 VPS，且确认机房没封 25。
2. **`MAIL FROM` 用自己的域名**，并配好 SPF/A 记录。用 `example.com` 这种会被 Google 在 MAIL FROM 阶段就 `550 5.7.1`，一条都查不出来。
3. **每个 IP 控速**。单连接建议 40 条 RCPT 就换连接，超过容易被重点关注；单 IP 撞到 `421` 就退避或换 IP，不要硬刚。
4. **校准探针**。开跑前先用一个确定不存在的随机地址试一条：如果它返回 `250`，说明这个 IP 已经被 Google 敷衍了（假阳性），整批结果不可信 —— 直接判 unknown，别输出。
5. **`5.7.1` 不是失效**。把反垃圾拦截当「账号不存在」是这类工具最常见的批量误判来源。
6. **归一化去重**。Gmail 忽略用户名里的 `.` 和 `+tag`：`a.b@gmail.com` 与 `ab@gmail.com` 是同一个账号。不清洗会导致大量重复计费和结果打架。
7. **企业邮箱别送检**。`@yourcompany.com` 的 Google Workspace 地址在 RCPT 阶段行为不同（可能是 catch-all），原站直接过滤掉，是对的。
8. **只信「存在」不信「能登录」**。查到 live 只代表地址注册过；账号是否被封、是否开了 2FA、密码对不对，RCPT 一概不知道。

---

## 六、吞吐与成本（估算）

一条连接 40 个 RCPT、单地址约 0.3s（同连接内是流水线，实际 40 条约 2–4s）：

| 配置 | 吞吐 | 说明 |
|---|---|---|
| 8 并发 × 40 条/连接 | 约 3000–5000 条/小时 | 单 IP，已接近 Google 容忍上限 |
| 20 个 IP 各 8 并发 | 约 6–10 万条/小时 | 这也是这类站敢卖「查活额度」的原因 |

真正的成本不在计算，在 **IP**：住宅/未封 25 的小 VPS 一个月的钱，就是这门生意的全部成本项。

---

## 七、这套设计里值得抄的地方

- **NDJSON 流式**：不用 WebSocket、不用轮询，`fetch` + `response.body.getReader()` 就能边算边渲染，进度条天然准确。
- **`pending` + `retry_after` 放在行内**：限流信息跟着结果走，前端不用猜，退避逻辑 10 行搞定。
- **未知单独一桶**：三分类（存活/失效/未知）+「不判为失效」的承诺，是这个工具可信度的全部来源。
- **上游错误位透传**（`http_code` / `errno` / `error`）：排查问题时能直接看到是网络、限流还是上游挂了。

---

## 八、算法一致性：凭什么说「和他同一族」

五个实验，每一个都在排除一类实现：

| # | 实验 | 观测 | 排除了什么 |
|---|---|---|---|
| 1 | 读前端 JS | 请求体里 `usernames` 只放归一化后的**邮箱**，密码在 `identifier()` 阶段就被切掉了 | **一切验密类算法**（IMAP AUTH / POP3 / SMTP AUTH / 网页登录）——服务端根本拿不到密码 |
| 2 | 点号与 `+tag` 变体 | `john@gmail.com`、`j.ohn@`、`jo.hn@`、`joh.n@`、`john+test@` **全部 live** | 本地正则、纯缓存、本地名单——只有把地址交给 Google 才会知道 `j.ohn` = `john` |
| 3 | Google HTTP 侧老 oracle | `mail.google.com/mail/gxlu` → `204` 无 `COMPASS`；`usernamerecovery?identifier=` → 存在与不存在返回同一份 5477 字节 HTML | 两个流传最广的 HTTP 判定法（都已失效） |
| 4 | 伸缩性 | 1 条 1806ms，10 条 2412ms，50 条 4796ms → 固定头 ~1.4s + **边际 60–67ms/条**；单条重查抖动 2.3–6.2s | 网页自动化（边际 ≥500ms/条）、IMAP（每条重新 TLS+AUTH，200–500ms/条） |
| 5 | 三态 + 脚注 | `live:true / false / null`，页脚明写「无法确认、限流或网络异常均列为未知，不判为失效」 | 二元判定器；对应 250 / 550-5.1.1 / 其余（421、450、5.7.1） |

**结论：算法族 = SMTP 会话内批量 `RCPT TO` 探测。置信度约八成。**

剩下两成是 Google 的 `accountlookup` batchexecute RPC（边际也是 60–100ms），但它要现取 flow token、极易被风控，跑几千条不现实，商业站不会押这个。

**不可证的部分**（只有 upstream 自己知道）：单连接塞多少个 RCPT、MX 轮换策略、退避参数、IP 池规模、有没有第二路校验兜底。这些我代码里都是自己拍的工程值，不是逆向出来的。

### 逐项对照

| 层 | 一致？ | 说明 |
|---|---|---|
| 判定目标（地址存在性，非验密） | ✅ | 可证，不是猜 |
| 判定信号映射（250 / 5.1.1 / 其余 unknown） | ✅ | |
| 对外协议（start/result/end、`reason`、`pending`、`from_cache`） | ✅ | 字段名、语义、错误文案逐字对齐 |
| 批大小（100/请求、5000/前端） | ✅ | 上一版我错写成服务端 5000，已按实测改成 100 |
| 大小写敏感 | ✅ | 线上拒大写，我同样拒 |
| 点号 / `+tag` | ✅ | 两家都**不做**折叠去重，同一个账号会被重复计费（共同的可优化点） |
| 传输层（同会话批量 RCPT、MX 轮换、421 重连） | ✅ | |
| 工程参数（连接内 RCPT 数、退避秒数、并发） | ❌ | 我拍的值，非逆向所得 |
| IP 池 | ❌ | 线上有池才敢免费 5000 条；我单 IP 几百条就吃 421 |
| 上游冗余（`x-social-check-provider: fbtools`） | ❌ | 它是二次封装第三方；我是直连 Google |
| 多平台 | ⚠️ | 线上只开 Gmail/Instagram/X；我只接了 Gmail |
| 缓存 | ❌ | 线上匿名请求 `from_cache` 恒 false；我默认缓存 7 天 |

一句话：**算法族一样，协议层能对到字节，工程层只到「同构」。**

### 唯一能坐实的办法：对拍

同一批 200 条真实样本（50 条确认存在 + 50 条确认不存在 + 100 条随机），两边各跑一次：

- 一致率 ≥ 99%，分歧全落在 `unknown` → 基本坐实同族
- 出现系统性分歧（它对某些地址判 live 而我的判 dead）→ 它的出口 IP 更干净，或另有第二路校验
- 它把某些格式直接拒（大写、非 gmail）而我放行 → 服务端校验逻辑不同
