# 指纹矩阵与一致性策略

这份文档回答两个问题：**改了哪些向量**、**为什么这么改**。

核心原则只有一条：**一致性 > 独特性**。

风控（含 creepjs 这类检测脚本）真正的杀招不是"你和别人不一样"，而是**"你自己的两套说法对不上"**：
主世界说 RTX 3060、Worker 说 RTX 3080；UA 说 macOS、字体列表是 Windows 的；说 8 核、Worker 里 16 核。
所以我们只改**不会自相矛盾**的维度，机器级向量一律跟随真实机器。

## 0. 一处关键事实：Worker 有自己的全局作用域

`Page.addScriptToEvaluateOnNewDocument`（Playwright 的 `addInitScript` 底层）只覆盖文档：
主框架 + iframe **会被注入**，`new Worker()` / `SharedWorker` / Service Worker **不会**。
它们读到的是原生值。下表「Worker 可见」列标 ✅ 的向量，**主世界必须与 Worker 相等**，否则就是铁证。

实测（同一实例，主世界 vs Worker）：

| 向量 | Worker 是否原生可见 | 处理 |
|---|---|---|
| `navigator.userAgent` | ✅ | 走 CDP `Emulation.setUserAgentOverride`，Worker 同步生效 |
| `navigator.platform` | ✅ | 锁死真实平台（Windows），不伪造 macOS |
| `navigator.hardwareConcurrency` | ✅ | 取 `os.cpus().length`，与真实一致 |
| `navigator.deviceMemory` | ✅ | 取 `os.totalmem()` 归一到 2/4/8/16/32 |
| `navigator.languages` | ✅ | 只用 `--lang` 真实产生的两项（如 `zh-CN,zh`），不再多塞 `en` |
| `Intl` 时区 | ✅ | 走 CDP `Emulation.setTimezoneOverride`，Worker 同步生效；取值链见 §1.5 |
| `WebGL UNMASKED_RENDERER` / `MAX_*` | ✅ | **默认不改**（`webglSpoof=false`），与真实 GPU 一致 |
| `OffscreenCanvas` | ✅ | 只做绘制层亚像素偏移，不碰像素读回 |
| `navigator.plugins` / `voices` / `mediaDevices` | ❌ 仅主世界 | 可按画像伪造，无对表格风险 |
| `screen.*` / `outerWidth` | ❌ 仅主世界 | 按画像伪造 |
| `AudioContext` | ❌ 仅主世界（Worker 没有） | 按画像加噪 |
| `document.fonts` / `measureText` | ❌ 仅主世界 | 按画像微扰 |

## 1. 向量矩阵

### 1.1 Navigator

| 向量 | 值来源 | 手法 |
|---|---|---|
| `webdriver` | 固定 `false` | 访问器覆盖（真实 Chrome 就是 `false`，返回 `undefined` 反而是异常） |
| `userAgent` / `appVersion` | 本机真实 Chrome 版本 | 上下文 `userAgent` + CDP metadata |
| `platform` / `vendor` / `vendorSub` / `productSub` | 真实平台；`Google Inc.` / `20030107` | 访问器覆盖 |
| `languages` / `language` | `--lang` 真实列表 | 访问器覆盖（与 Worker 一致） |
| `hardwareConcurrency` / `deviceMemory` | 真实机器 | 访问器覆盖（`varyHardware=true` 可改，但会与 Worker 冲突） |
| `maxTouchPoints` | `0` | 访问器覆盖 |
| `doNotTrack` / `pdfViewerEnabled` / `cookieEnabled` / `onLine` | `null` / `true` / `true` / `true` | 访问器覆盖 |
| `oscpu` / `cpuClass` | `undefined` | 显式置空（Firefox 专属字段） |
| `javaEnabled()` | 返回 `false` | 方法替换 |
| `userAgentData.brands/platform/mobile` | 画像 | `NavigatorUAData.prototype` 访问器 |
| `userAgentData.getHighEntropyValues` | arch/bitness/platformVersion/uaFullVersion/fullVersionList | 包装原方法后合并画像值 |
| `plugins` / `mimeTypes` | 5 个 PDF 插件 + 2 个 MIME | 数组原型的 `Plugin`/`PluginArray`/`MimeType` 全挂上，`instanceof` 与 `[object PluginArray]` 都成立 |
| `connection` | effectiveType/rtt/downlink | `NetworkInformation` 原型对象 |
| `permissions.query` | 固定 `prompt`（存储类 `granted`） | 包装原方法；返回值挂 `PermissionStatus` 原型 |
| `Notification.permission` | `default` | 访问器覆盖 |
| `getBattery()` | level 0.55~0.99 | 返回挂 `BatteryManager` 原型的对象 |
| `mediaDevices.enumerateDevices` | 麦克风/扬声器/摄像头 | 原生为空才补，挂 `MediaDeviceInfo` 原型 |
| `speechSynthesis.getVoices` | 5~6 个系统语音（按语言排序） | 挂 `SpeechSynthesisVoice` 原型 |

### 1.2 屏幕 / 窗口

| 向量 | 值 |
|---|---|
| `screen.width/height/availWidth/availHeight/colorDepth/pixelDepth` | 画像（1920×1080 / 1536×864 / 2560×1440 …） |
| `screen.orientation` | `landscape-primary|0`，挂 `ScreenOrientation` 原型 |
| `devicePixelRatio` | 1 |
| `outerWidth/outerHeight` | 视口 + 浏览器 UI 高度，且不超过屏幕 |
| `screenX/screenY/screenLeft/screenTop` | 0,0 |

### 1.3 Canvas / Audio / 字体

| 向量 | 手法 | 为什么不加像素噪点 |
|---|---|---|
| Canvas 文本渲染 | `fillText`/`strokeText` 内部 `translate(±0.35px, ±0.35px)` 后绘制再 `restore` | 像素级噪声会被 creepjs 判为 `rgba noise`（自证在伪装），而且 `getImageData` 与 `toDataURL` 两条读回路径会互相矛盾 |
| `measureText().width` | ±0.005px（低于像素分辨率） | 让字体指纹带画像差异，不影响排版 |
| `OffscreenCanvas` 文本 | 同上 | Worker 里也有，保持同一套偏移 |
| `AnalyserNode.getFloat/ByteFrequencyData` | ±0.0001 | 主世界专属，无对表风险 |
| `AudioBuffer.getChannelData` | ±1e-7（每 buffer 只扰动一次） | 对齐 fingerprintjs 一类离线音频指纹 |

### 1.4 其他

| 向量 | 手法 |
|---|---|
| `window.chrome.app/runtime/csi/loadTimes` | headless 里完全缺失，这里补齐成真实形状（含 `runtime.id === undefined`、`toJSON` 语义） |
| `matchMedia` | `prefers-color-scheme: light`→true、`prefers-reduced-motion: no-preference`→true、`hover:hover`、`pointer:fine`、`display-mode:browser` 全部与画像自洽 |
| `WebRTC` | `createOffer/createAnswer/setLocalDescription` 清 SDP 里的内网 IP；`icecandidate` 事件把 IP 改写成 `0.0.0.0`（mDNS `.local` 保留） |
| 自动化残留 | 删除 `cdc_*`、`$cdc_*`、`__webdriver*`、`__playwright*`、`domAutomation*` 等全局属性 |
| `Function.prototype.toString` | 所有被替换的原生方法 name/length 还原，`toString()` 返回 `function xxx() { [native code] }` |

### 1.5 时区与代理国家的一致性

这一类矛盾比「两个号指纹相同」更容易被抓：**时区、语言、出口 IP 三处各自说实话，合起来就是谎**。历史证据 `docs/live-creepjs.txt`：

```
Timezoned  GMT+06:00 / Asia,Urumqi      ← 时区在乌鲁木齐
Intl       zh-CN                        ← 语言是中国大陆
WebRTC     ip: 34.143.254.131           ← 出口在新加坡（GCP）
```

根因是旧实现让语言在候选里随机：`TZ_BY_LANG['zh-CN'] = ['Asia/Shanghai','Asia/Urumqi','Asia/Shanghai']` + `pick()`，
于是**只要账号没填 `proxyCountry`，就有 1/3 概率落到 Asia/Urumqi**。

#### 优先级（`resolveTimezone`，`src/fingerprint.js`）

从高到低，第一个「合法 IANA 且不是离群值」的胜出：

| # | 来源 | 说明 |
|---|---|---|
| 1 | `account.timezone` | 账号显式指定，最高优先；即使是离群值也保留，只由 `geoConsistency` 标记 |
| 2 | `config.fingerprint.forceTimezone` | 运维显式覆盖，等同账号级意图 |
| 3 | `account.proxyInfo.timezone` | 代理体检实测（`checkProxyGeo` 的 ip-api 结果），**要过 IANA 校验** |
| 4 | `TZ_BY_COUNTRY[account.proxyCountry]` | 代理归属国家的主时区 |
| 5 | `TZ_BY_LANG[locale]` | 语言主时区（每语言**只有一个**，不再随机） |
| 6 | `config.timezoneFallback` | 默认 `Asia/Shanghai` |
| 7 | `Asia/Shanghai` | 兜底硬值 |

校验方式：`new Intl.DateTimeFormat(undefined,{timeZone:x})` 不抛 `RangeError` 才算合法；非法值静默跳过到下一级。

#### 离群时区黑名单

`Asia/Urumqi`、`Asia/Kashgar`（及其规范化等价物 `Asia/Urumqi`）、`Asia/Chongqing`、`Asia/Harbin`、`PRC`。
前两个是真正会偏离主时区 2 小时的；后三个在 ICU 里会被规范化成 `Asia/Shanghai`，所以判定时会先把「等于主时区」的别名剔掉，避免把上海本身误判成离群。

- 自动链路（第 3–6 级）遇到离群时区**直接跳过**，不给随机缝隙；
- 第 1、2 级（显式指定）保留原值，但会在 `geoConsistency.reasons` 里记一条 `tz_outlier`；
- 追加黑名单：`fingerprint.timezoneOutliers: ["Asia/..."]`（config）。

#### `geoConsistency` 字段

画像对象新增 `timezoneSource` / `proxyCountry` / `geoConsistency` 三个字段（`timezone` 原本就有）；
`src/server.js` 的 `accountView` 通过 `fingerprintSummary` 把三个新字段一起带出去，前端不用改就能看到。

| 字段 | 含义 |
|---|---|
| `timezone` | 最终时区（IANA，已规范化） |
| `timezoneSource` | `account` / `config` / `proxyGeo` / `country` / `lang` / `fallback` / `hardFallback` |
| `proxyCountry` | 代理体检得到的国家码，未体检过为空串 |
| `geoConsistency` | `{ ok, level: 'ok'|'warn'|'mismatch', reasons: [{code, level, detail}] }` |

判定规则（只描述，**不改任何画像值**）：

| code | level | 触发条件 |
|---|---|---|
| `tz_country_mismatch` | mismatch | 时区所属国家 ≠ 代理国家（IP 在 SG、时区在 NY） |
| `locale_country_mismatch` | mismatch | locale 主语言 ≠ 代理国家主语言（IP 在 SG 却报 `zh-CN`） |
| `tz_locale_mismatch` | warn | 时区所属国家的主语言 ≠ locale 语言（`zh-CN` + `Asia/Singapore`） |
| `tz_offset_vs_locale` | warn | 时区偏移与基准时区相差 > `tzOffsetToleranceHours`（默认 2h） |
| `tz_outlier` | warn | 时区落在离群黑名单里 |

基准时区的取法：**有国家取该国主时区，没国家取 locale 主时区**；
`en-US` 是例外——`LANG_BY_COUNTRY` 把 SG/DE/FR/NL/AU 全都映射成 `en-US`，它只是「非中文区」的占位语言，拿它当地理基准会大面积误报，所以无国家时 `en-US` 不参与偏移比对。

`level`：任一 mismatch → `mismatch`；否则有 warn → `warn`；一条 reason 都没有 → `ok`。
locale 不会被时区反推着改：locale 只跟 `LANG_BY_COUNTRY[proxyCountry]` 走，时区跟代理实测/国家走，两者不一致时报 `geoConsistency`，不偷偷改值。

#### 已建 profile 的追改

`Emulation.setTimezoneOverride` 是唯一在 **sidecar / chrome / chromium** 三种模式都成立的路径
（`chrome`/`chromium` 的 `timezoneId` 只覆盖启动时新建的页面；`sidecar` 走 `connectOverCDP`，没有 `timezoneId` 入口）。
`src/browser.js` 的 `alignTimezone()` 在 CDP 建立后、任何导航之前下发覆写，并且**回读** `Intl.DateTimeFormat().resolvedOptions().timeZone` 再断言，日志形如：

```
时区已对齐: tz=Asia/Singapore 来源=country 实测=Asia/Singapore kind=sidecar
```

换代理后重新 `openProfile()` 就会用新的 `proxyInfo.timezone` / `proxyCountry` 重算画像并追改，无需删 profile。
启动参数的 `--lang` 只管 locale，与这条链路无关（不要混着改，否则 `--lang` 与 CDP locale 会互相打架）。

#### 复验

```bash
node --check src/fingerprint.js && node --check src/browser.js
node scripts/fp-audit.js            # 看「时区 / 地理一致性」段（含纯函数链路断言）
```

审计报告 `docs/fp-audit.json` 的 `timezone` 段同时记录：主世界/Worker 实测时区、基准时区与偏移差、
三个纯函数样例（`proxyCountry=SG` / `proxyInfo.timezone=America/New_York` / 裸账号 40 次抽样）。

最小手工复验（不需要起 Chrome）：

```bash
node -e "import('./src/fingerprint.js').then(m=>{
  for (const a of [{fpSeed:'a',proxyCountry:'SG'},{fpSeed:'b',proxyInfo:{timezone:'America/New_York'}},{fpSeed:'c'}])
    console.log(m.fingerprintFor({id:a.fpSeed,...a}).timezone, m.fingerprintFor({id:a.fpSeed,...a}).timezoneSource);
})"
```

期望：`Asia/Singapore country` / `America/New_York proxyGeo` / `Asia/Shanghai lang`，且任何一次都不出现 `Asia/Urumqi`。

## 2. 三个开关（`config/settings.json` → `fingerprint`）

| 开关 | 默认 | 打开后的代价 |
|---|---|---|
| `webglSpoof` | `false` | 主世界显示伪造显卡，Worker 显示真实显卡 → **对不上**。只在确定目标站点不在 Worker 里读 GPU 时开 |
| `allowCrossPlatform` | `false` | 会生成 macOS 画像，但字体列表、Worker platform、`--lang` 环境仍是 Windows → **对不上** |
| `varyHardware` | `false` | 核心数/内存每号不同，但 Worker 报真实值 → **对不上** |

时区相关的两个新增项（不改变「一致性优先」，只是可调参数）：

| 配置 | 默认 | 作用 |
|---|---|---|
| `fingerprint.tzOffsetToleranceHours` | `2` | 时区偏移与基准时区的容忍差；超过就记 `tz_offset_vs_locale`，审计报 warn |
| `fingerprint.timezoneOutliers` | `[]` | 追加离群时区黑名单（IANA 名），自动链路会跳过它们 |

一句话：这三个开关是为"明知道对方不查 Worker"的场景准备的；默认全关，是因为 24/7 跑批量时**稳定比花哨值钱**。

## 3. 审计结果（`npm run audit`）

同一台机器开三个实例，逐项对照：

```
画像命中断言: 24/24        注入后每个向量都等于画像声明值
主世界 / Worker 一致性: 8/8  UA、platform、核数、内存、语言、时区、GPU、MAX_TEXTURE_SIZE 全部对齐
双画像隔离: 5/6            两号之间 canvas / audio / 像素读回 / 屏幕 / viewport 均不同（时区可能撞同一个城市）
反检测专项: 14/14          plugins / voices / 媒体设备 / outer 尺寸 / 无 Headless / 无 Electron / iframe 一致 / toString 原生 / 非 SwiftShader
```

时区/地理一致性是新增的一段（`docs/fp-audit.json` → `timezone`），条数随断言增加而变，逐条打印 `[PASS]/[FAIL]`，
其中「国家优先」「proxyInfo 优先」「裸账号 40 次抽样」「离群时区过滤」这四条是纯函数断言，**不需要起 Chrome 也能验**。

真实站点（`npm run audit:live`）：

- **bot.sannysoft.com**：全部 `passed`（含 `Plugins is of type PluginArray`、`TRANSPARENT_PIXEL`、`CHR_DEBUG_TOOLS`、`SEQUENTUM`、`VIDEO_CODECS`）
- **creepjs**：`like headless 25%` / `headless 33%` / `stealth 40%`，未出现 `lies` 段

creepjs 的 `chromium: true` 与那两个百分比是它基于 CDP 存在性的启发式估分（CDP 只要有 DevTools 连接就会计入），不是"说谎"检测。真正的 `lies` 段在我们的实例上没有触发——这才是要看的指标。

## 4. 这套方案的天花板

改不到的层面（不属于 JS 注入能解决的范围）：

1. **TLS / HTTP2 指纹**：JA3、扩展顺序、ALPN、H2 帧特征——由 Chrome 二进制与网络栈决定，跟 JS 无关。
2. **字体清单**：`document.fonts` 枚举的是系统真实安装字体；要虚拟化必须改二进制或注入字体配置。
3. **CDP 存在性**：只要 Playwright 连着 DevTools，就有 `Runtime.enable` 一类的可探测痕迹；sidecar 模式已尽量减少（无 `--enable-automation`、无 `--remote-debugging-pipe`）。
4. **行为轨迹**：鼠标轨迹、键入节奏、页面停留、点击热区——需要单独的行为模拟层（本工具只做了输入节流 35ms/字符）。
5. **IP 信誉**：机房 IP、被标记段、与账号历史国家不一致——这条比任何指纹都重要。

所以「指纹全做好」的准确含义是：**JS 可见的每一层都自洽且每个号独立**。剩下的由代理质量和行为决定。
