# WebRTC 真实出口 IP 收口

这份文档回答四个问题：**WebRTC 从哪儿漏**、**两层防护各自挡什么**、**为什么不能无脑强制 relay**、**怎么验证和还有什么漏**。

背景实证（`docs/live-creepjs.txt`，整改前）：

```
host connection:
candidate:4116152343 1 udp 2113937151 90a3ca6c-....local 60830 typ host       ← host 已是 mDNS，没漏
foundation/ip:
type & base ip: 4116152343
ip: 34.143.254.131                                                            ← 真实出口 IP 在这里
stun connection:
candidate:4232863326 1 udp 1677729535 0.0.0.0 37877 typ srflx raddr 0.0.0.0   ← 旧实现把 IP 一律糊成 0.0.0.0
```

旧实现（只重写 `createOffer/createAnswer/setLocalDescription` + 在 `icecandidate` 上改字段）有两个硬伤：

1. `RTCSessionDescription.sdp` 只有 getter，strict 模式下 `d.sdp = ...` 直接抛 `TypeError`，被 `try {} catch {}` 吞掉 —— **createOffer 那条路其实一直没生效**。
2. `getStats()` 完全没管，而 creepjs 的 `foundation/ip` 就是从候选对象/统计对象里取地址；`RTCIceCandidate` 构造函数也没管。

所以「顺手把 IPv4 换成 0.0.0.0」既没堵住漏，又把 SDP 改成了一眼假的形状。

---

## 1. 泄露面：五处，缺一处就白做

| 出口 | 谁在读 | 泄露内容 | 备注 |
|---|---|---|---|
| `candidate:` 文本（`RTCIceCandidate.candidate`、`icecandidate` 事件） | 任何页面脚本 | srflx/relay 候选第 5 段就是公网地址 | host 候选默认是 `<uuid>.local`（mDNS），本身不泄露 |
| `RTCIceCandidate.address` / `.relatedAddress` / `.url` | 同上 | 与候选串同源的第二套字段 | 只改字符串不改对象，读 `address` 的脚本照样拿到真 IP |
| SDP（`createOffer`/`createAnswer`/`localDescription`/`setLocalDescription`） | 信令、抓包、creepjs | `a=candidate:` 行 | 旧实现删 `typ host` 行，会让 m-line 与候选对不上 |
| `getStats()`：`local-candidate` / `remote-candidate` / `candidate-pair` / `relay-candidate` | creepjs、各类指纹库 | `address`、`ip`、`relatedAddress`、`url` | `url` 里的 `turn:1.2.3.4:3478` 也是地址 |
| 页面自己 `new RTCIceCandidate({candidate})` | 少数站点/检测脚本 | 构造入参原样回读 | 需要构造器层覆盖 |

外加一层网络面：**STUN 服务器本身**会看到你的出口 IP（见 §5）。

---

## 2. 两层防护，各挡一半

### 2.1 浏览器层（`src/sidecar.js`）

`webrtcArgs()` 按有无代理给不同策略，参数由 `buildSidecarArgs()` 统一产出，`startSidecar()` 与 `sidecarCommand()` 共用同一份，**手动复现命令和真实启动参数不会漂移**。同一个 `webrtcArgs()` 也被 `browser.js` 的 `chrome` / `chromium` 分支直接展开进启动参数（不经 `buildSidecarArgs()`），所以这两条自起路径的取值和 sidecar 一致（矩阵见 §5 第 2 条）。

| 场景 | 参数 | 作用 |
|---|---|---|
| 有 `--proxy-server` | `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` | 非代理 UDP 全不发，STUN 打不出去，srflx 候选不产生；host 候选仍在（mDNS 隐藏） |
| 直连（无代理） | `--force-webrtc-ip-handling-policy=default_public_interface_only` | 只暴露默认公网接口、不暴露多网卡内网地址；**不禁 UDP**，保证网页语音/会议能用 |

直连为什么必须降级：没有代理可走的情况下 `disable_non_proxied_udp` 会让所有非代理 UDP 全部失败，正常 WebRTC 业务直接连不上 —— 那是拿可用性换指纹，检测面反而更异常（一个「WebRTC 完全不可用」的浏览器）。

mDNS 混淆不能关：**不要**加 `--disable-features=WebRtcHideLocalIpsWithMdns`。host 候选显示成 `<uuid>.local` 是 Chrome 原生隐私能力，关掉它等于把内网地址主动交回去。

#### 关于 `--webrtc-ip-handling-policy`：实测结论（重要）

按直觉应该和 `--force-webrtc-ip-handling-policy` 成对出现，但**本机 Chrome 157 实测这个 WebRTC 层开关更狠**，会连 host 候选一起掐掉：

| 启动参数 | icecandidate 数量 |
|---|---|
| `--force-webrtc-ip-handling-policy=default_public_interface_only` | 1（`<uuid>.local ... typ host`） |
| 同上 **+** `--webrtc-ip-handling-policy=disable_non_proxied_udp` | **0** |
| `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`（无代理） | 1 |
| 同上 **+** `--webrtc-ip-handling-policy=disable_non_proxied_udp` | **0** |
| 只加 `--webrtc-ip-handling-policy=disable_non_proxied_udp` | **0** |

三次重复一致（`iceGatheringState` 都到 `complete`，但一个候选都不发）。零候选 = WebRTC 整体不可用，是比泄露更好认的判头，还会打断正常业务。

所以默认**只发 `--force-webrtc-ip-handling-policy`**。确实需要「彻底禁 WebRTC」时才显式打开旧开关：

```powershell
$env:SC_WEBRTC_LEGACY_POLICY = '1'    # 或 startSidecar(..., { webrtcLegacyPolicy: true })
```

### 2.2 页面层（`src/stealth.js` 第 8 节）

四个出口一起改，全部走仓库既有的 `mask()` / `defGetterFn()` / `defMethod()`，`toString` 保持 `[native code]`。

**地址改写规则**

- 目标段：IPv4 → `192.0.2.0/24`（RFC 5737 TEST-NET-1，文档保留段，真实链路不可能出现）；IPv6 → `2001:db8::/32`（RFC 3849）。
- 幂等：已经落在文档段的地址不再改写。
- 保留：`127.0.0.1`（`o=` 行本来就是它）、`0.0.0.0`、`::`、`*.local` mDNS 名、域名。这些不是泄露，改了反而假。
- 恒定映射：同一原始 IP 永远映射到同一个假地址（`FNV-1a(seed|webrtc|ip) % 254 + 1`），所以候选串、`relatedAddress`、`getStats` 两个出口互相对得上。
- 结构保留：`candidate:<foundation>` 第 0 段不动，`component`/`protocol`/`priority`/`port`/`typ`/`generation`/`ufrag`/`network-cost` 全不动 —— **只换 IP 段，一行都不删**。

**四个出口**

| 出口 | 做法 |
|---|---|
| SDP | 逐行处理：`a=candidate:` 行走候选串改写；`o=`/`c=` 行只处理 `IN IP6 <addr>` 后面那个地址（避免误伤 `a=fingerprint` 的十六进制分组）；其余行只做 IPv4 替换。`createOffer/createAnswer` **重造** `RTCSessionDescription`（不再对只读 `.sdp` 赋值），`localDescription/currentLocalDescription/pendingLocalDescription/remoteDescription` 用访问器包装，`setLocalDescription` 在入口清洗 |
| `icecandidate` 事件 | 两条路都要包：`onicecandidate` 属性写成访问器（`WeakMap` 存用户回调，`get` 回读原函数），`addEventListener/removeEventListener` 用同一个 `WeakMap` 做 `fn → wrapped` 映射（保证注销能对上）。事件里 `candidate/address/hostCandidate` 一并清洗 |
| `getStats()` | 包装 `RTCPeerConnection` / `RTCRtpSender` / `RTCRtpReceiver` 的 `getStats`，返回值用 `Proxy` 包住原生 `RTCStatsReport`，`get/has/forEach/keys/values/entries/size/迭代` 全部走清洗后的 Map；`instanceof RTCStatsReport`、`Symbol.toStringTag` 保持原生。清洗 `address/ip/relatedAddress/hostCandidate/url`，`port/protocol/foundation` 不动 |
| `RTCIceCandidate` | 构造入参先清洗（`candidate/address/relatedAddress/url`），再用**原生构造器**重造，`address`/`relatedAddress`/`toJSON()` 由候选串派生，天然自洽；`instanceof`、`toString` 原生化都保留 |

**构造函数**

- 默认 `iceServers: []`（断掉去 STUN 的路），但**不动** `iceTransportPolicy`：调用方传 `relay` 就用 `relay`，不传就是 `all`。
- 想保留 STUN（某些站点必须）：`FP.webrtc = { iceServers: 'keep' }`。
- 想让这一层整体停手：`FP.webrtc = { enabled: false }`。

**开关**：`FP.webrtc` 由 `buildInitScript()` 透传（`fingerprint.js` 目前不产出该字段），页面端按 `typeof FP.webrtc === 'object'` 判断，**缺字段即启用**，不会因为字段缺失报错。可选项：

| 字段 | 默认 | 作用 |
|---|---|---|
| `enabled` | `true` | `false` 时整段 WebRTC 处理不执行 |
| `iceServers` | `'strip'` | `'keep'` 时不剥 `iceServers` |
| `transportPolicy` | 不设置 | `'relay'` 时强制 `iceTransportPolicy:'relay'`（严格模式，会打断普通站点） |
| `v4Prefix` | `'192.0.2.'` | 换文档段（如 `'198.51.100.'`） |

### 2.3 两层分工

| 层 | 挡住什么 | 挡不住什么 |
|---|---|---|
| 浏览器层 | 真实公共 IP 进入候选（srflx）、多网卡内网地址外泄、STUN 直连 | 页面里已经拿到的对象/统计值（那是页面层的事） |
| 页面层 | 所有**页内可读**的地址：SDP、事件、`getStats`、`RTCIceCandidate` | 真实 UDP 包本身仍然离开主机（§5） |

只做浏览器层：页面层在四种模式（`sidecar` / `chrome` / `chromium` / `attach`）都生效，但启动参数只在 `sidecar` / `chrome` / `chromium` 三种**自起**模式带 `--force-webrtc-ip-handling-policy`，`attach` 例外（接管的是既有进程，启动参数不由本仓库决定，见 §5 第 2 条的矩阵）。
只做页面层：网络层仍然把真实 UDP 打到 STUN 服务器，服务端有记录；且 httponly 之外的原生接口（如 WebTransport/QUIC）不受这段脚本约束。

---

## 3. 为什么不能无脑强制 `iceTransportPolicy: 'relay'`

看起来最干净的方案是构造时统一塞 `iceTransportPolicy: 'relay'`：没有 TURN 服务器时不产生任何非中继候选，IP 自然不泄露。问题是：

1. **普通站点直接不可用**。网页语音、视频会议、P2P 传文件默认靠 host/srflx 直连；强制 relay 后必须有可用 TURN，否则 ICE 永远不 `connected`，表现为「一直转圈 / 呼叫失败」。
2. **行为本身就异常**。真有用户浏览器默认 relay 吗？没有。这属于把指纹从「IP 泄露」换成「WebRTC 行为不像人」。
3. **它并不比伪造更安全**。relay 候选里的 TURN 地址、`url` 字段仍然要清洗（那是页面层的工作），强制 relay 只是把泄露面缩小，不是消除。

结论：默认**伪造**（候选照常产生，地址换成文档段），relay 只作为调用方自己的选择保留。要严格模式才显式开 `FP.webrtc.transportPolicy = 'relay'`。

---

## 4. 怎么验证

### 4.1 creepjs（`https://abrahamjuliot.github.io/creepjs/`）

看 **WebRTC** 那一块的三行：

| 行 | 期望 |
|---|---|
| `host connection:` | `candidate:<foundation> 1 udp ... <uuid>.local <port> typ host ...` —— mDNS 名保留，**不应出现任何点分 IPv4** |
| `foundation/ip:` | `type & base ip` 是 foundation（数字，不变）；`ip:` 必须是 `*.local` 或 `192.0.2.x`，**不能是公网地址** |
| `stun connection:` | 要么整行不出现（浏览器层把 STUN 断了），要么地址是 `192.0.2.x`（页面层改写生效）；出现真实公网 IP 即为未收口 |

同时看 `WebRTC` 块的总 hash 是否随实例变化 —— 每个 profile 的 `seed` 不同，假地址也不同，不会变成所有实例共用的固定指纹。

### 4.2 本地自检（不启浏览器）

```powershell
node --check src/stealth.js
node --check src/sidecar.js
node "$env:TEMP\sc-webrtc-verify\verify.mjs"     # stub 环境跑完整注入脚本：SDP / 事件 / getStats / 构造器
```

`verify.mjs` 会断言：注入脚本可编译、含 `RTCPeerConnection`/`getStats`/`relatedAddress`/`icecandidate`/`relay`、**不含** `typ host` 整行删除式实现；并在 stub 里验证 foundation 不变、mDNS 保留、`getStats` 四类报告全部清洗、`instanceof`/`toString` 不变。

### 4.3 真实浏览器一次性验证（用生产参数）

```powershell
node "$env:TEMP\sc-webrtc-verify\live.mjs"
```

`--headless=new` + 临时 profile + 9501 以上端口，参数直接取自 `webrtcArgs()`；跑完自动关进程、删 profile。断言：候选只有 `<uuid>.local`、`localDescription` 无真 IP、`getStats` 仍 `instanceof RTCStatsReport` 且 `size` 可用、各 `toString` 仍是 `[native code]`。

### 4.4 手动复现启动命令

```powershell
node -e "import('./src/sidecar.js').then(m=>console.log(m.sidecarCommand({email:'a@b.c'},{locale:'zh-CN',viewport:{width:1280,height:800}})))"
```

输出里应能看到 `--force-webrtc-ip-handling-policy=...`，直连时值为 `default_public_interface_only`，带代理时值为 `disable_non_proxied_udp`；默认**不应**出现 `--disable-features=WebRtcHideLocalIpsWithMdns`。

---

## 5. 残留风险

1. **网络面挡不住**：页面层改的是「页面能读到什么」。真实的 UDP 包仍然从本机发出，打向 STUN/TURN 服务器；那些服务器（以及链路上的观测点）依旧能看到真实出口 IP。要真正兜住这一层，只能靠**代理/隧道在网络层转发**（SOCKS5 UDP ASSOCIATE、TURN over TCP、或系统级 VPN），加上浏览器层的 `disable_non_proxied_udp`。直连模式下这一条无解，只能接受。
2. **四种模式的覆盖矩阵**：`webrtcArgs()` 由浏览器层统一产出，`sidecar` / `chrome` / `chromium` 三条路径都把它展开进真实启动参数，`attach` 除外（接管的是别人的进程）：

   | 模式 | 启动参数 | 页面层 | 说明 |
   |---|---|---|---|
   | `sidecar` | `--force-webrtc-ip-handling-policy=<disable_non_proxied_udp\|default_public_interface_only>` | ✅ | 真实 Chrome + CDP 接管；参数由 `sidecar.js · webrtcArgs()` 经 `buildSidecarArgs()` 产出，`startSidecar()` 与 `sidecarCommand()` 共用（§2.1） |
   | `chrome` | 同 `sidecar` | ✅ | Playwright 起系统 Chrome（`channel:'chrome'`），落在 `browser.js · launchPersistent()` 的 chrome 分支，`webrtcArgs(parsed?.server ?? null, { legacy: config.webrtc?.legacyPolicy === true })` 展开进 `args`（核对时 L204–216，展开点 L209） |
   | `chromium` | 同上 | ✅ | 内置 chromium；chrome 启动失败时也回落到这一支，同一个 `launchPersistent()`（核对时 L217–223，展开点 L219） |
   | `attach` | ❌ 不注入 | ✅ | `connectOverCDP(config.attachEndpoint)` 接既有实例，`--force-webrtc-ip-handling-policy` 由原实例决定，本仓库不该插手（`browser.js` attach 分支） |

   策略名同时打在每个实例的就绪日志里（`webrtc=<policy>`，`attach` 记 `off`），现场核对直接看那一行就行，不用猜参数有没有生效。`--webrtc-ip-handling-policy`（不带 `force`）仍只在 `SC_WEBRTC_LEGACY_POLICY=1` 或 `config/settings.json` 里显式写 `webrtc.legacyPolicy: true`（`config.webrtc?.legacyPolicy` 缺省不存在）时出现，原因见 §2.1。
3. **attach 模式**：接的是既有实例，`--force-webrtc-ip-handling-policy` 由那个实例决定，本仓库管不到。
4. **候选数量本身是特征**：剥离 `iceServers` 后站点只拿到 host 候选，公网直连的站点可能拿不到 srflx 而连不通；对「必须 P2P 直连」的站点属于预期代价，可按需 `iceServers: 'keep'`。
5. **IPv6**：`2001:db8::` 改写覆盖候选串与 `o=`/`c=` 行的 `IN IP6`；若站点从别的接口（如 WebTransport、WebGPU 自建 UDP）拿地址，不在这段脚本覆盖范围内。
6. **伪造地址的一致性**：假地址恒定为 `192.0.2.x`，若风控方把「地址落在 TEST-NET-1」当成硬特征（少数检测方会这么干），仍然可见。这是「文档保留段更安全」与「看起来像真实私网」之间的取舍，必要时用 `FP.webrtc.v4Prefix` 换到 `10.x`/`172.16.x` 之类的私网段（会牺牲一点「不可能是真实链路」的性质）。
