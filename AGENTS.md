# Foogle · 多账号编排系统

**当前状态**：本项目已从自研 Python/Flask 系统切换为 Node.js 主体（原 Sidecar 源码演化而来）。
旧 Python 版文件（`app.py` `database.py` `totp.py` `templates/` `static/` `venv/`）已退役，仅作参考留存，可删。

## 部署与同步（2026-12-14 起 git 化，弃用 scp 直传）

- **源**：本机 `/Users/juqinzheng/scripts/foogle` 是唯一 git 工作区。
  远端：`origin`=jackqzz/foogle · `geeks`=42geeks/foogle（两远端保持同步推）
- **服务器**（均为真 git clone，HEAD 应=origin/main）：
  - `ssh youngj` → `/home/jqz/foogle`
  - `ssh jolte` → `jolte@47.108.239.12 -p 8833`（key `~/.ssh/home.prv`）→ `/home/jolte/foogle`
- **拉取鉴权**：两库 `core.sshcommand` 均指向 `~/.ssh/jackqzz.prv`（已就位，jackqzz 身份拉取）。
  youngj 另有 `~/.ssh/config` 配 flappyknight 协作者 key 兜底
- **部署流**：本机 `git push origin main`（+geeks）→ 服务器 `git fetch origin && git reset --hard origin/main`
  → `git status` 应只剩 `??` 临时产物 → **`cd web && npm ci && npm run build`**（React 控制台，dist gitignore 不入库，
  每次部署必建）→ `./restart.sh`
- **服务器 node 路径**：youngj 走 nvm 自举（`export NVM_DIR=$HOME/.nvm && . $NVM_DIR/nvm.sh`）；
  jolte 无 nvm，node 在 `/home/jolte/node/bin`（部署命令前置 `export PATH=/home/jolte/node/bin:$PATH`）
- **铁律**：服务器侧**绝不手改文件**——`reset --hard` 会静默覆盖非 git 来源的改动；
  要改就回本机改走 commit。data/ config/settings.json node_modules profiles/ 均 gitignore 不受 reset 影响

## 重启（务必用脚本，别手动 kill+起）

```bash
./restart.sh       # 幂等安全重启：kill → 等端口真释放（旧实例关远程浏览器要十几秒）→ 起 → 健康检查
```

**手动 `kill + nohup node` 是自杀式重启**：旧进程关远程浏览器连接需 10-20 秒，端口未释放
新进程秒起必撞 EADDRINUSE 双死（2026-12-03 实证掉线根因）。restart.sh 等最多 40 秒+强杀兜底。

## 启动

```bash
./start.sh          # 或 npm start / node src/server.js
```

控制台 http://127.0.0.1:8787 。旧 Python 版用的 8899 端口已废弃。

## 系统概述（详见 README.md 与 docs/）

- **母子模型**：母号 = Google 家庭组管理员投影，1 母 : 5 子容量；第三态 standalone（未分组）
- **四条自动化**：自动登录（含 TOTP）/ 家庭邀请 / 关闭支付资料 / 二维码降级（非主线）
- **指纹浏览器**：每号独立 Chrome profile + 指纹 + 代理；sidecar 模式用真实 Chrome + CDP 接管
- `src/server.js` 控制台服务 · `src/store.js` 账号库（data/db.json）· `web/` React 后台 · `public/` 登录与扫码页面资源
- 网页后台从 `/` 进入，部署前运行 `npm --prefix web run build`。`/app/...` 页面链接跳转到新的根路径。

## 本机 macOS 适配（已做的改动，勿回退）

1. **`src/fingerprint.js` 平台选择**：原实现无条件锁 Windows 平台。已改为跟随宿主机
   （`process.platform === 'darwin'` → mac 画像）。在 mac 上用 Windows 画像会造成
   UA 与真实 GPU/Worker 平台的自证矛盾，这是反检测设计最忌讳的。
2. **`src/fingerprint.js` 屏幕探测**：补了 darwin 分支（`system_profiler SPDisplaysDataType`），
   优先取 "UI Looks like"（逻辑分辨率），Retina 主屏无该行时物理分辨率 ÷2。
3. Electron 桌面壳（`gugugaga-desktop/`）是 Windows 专用，macOS 直接用网页面板即可。

## UI 布局（2026-12-03 钻取式层级重构）

右侧导航栏 + 三页面结构：`public/index.html`
- **账号页** `#page-accounts`：钻取式两级层级 + 任务队列 + 日志（默认页），页头有 刷新/导入/导出
- **代理页** `#page-proxies`：代理池全量管理
- **设置页** `#page-settings`：运行设置（保存后停留本页，toast 反馈）
- 切换逻辑在 app.js bind() 的「右侧导航」段：进代理页触发 loadPool()、进设置页触发 loadConfig()
- 仍为弹窗的：导入三段式 / 文本导出 / 挂载子号 / 补充子号资料
- 注意 `.page[hidden]` 必须显式 `display:none`（flex 会吃掉 hidden 属性，老坑）；
  `[data-batch][hidden]` 同理已兜底

### 钻取层级（核心心智：母子绝不同表）

- **外层=母号列表**：只有母号行 + 未分组折叠区（standalone 不是子号，不违反层级），
  子号绝不出现。母号行首按钮「子号 n ›」（data-drill）进入子号操作台
- **容量概念已废**（2026-12-03 用户裁决）：挂载数=组织关系不是家庭席位。无超容警告/拦截，
  adopt 不再限数；Google 家庭组 5 席位上限是服务端事实，邀请超发由 Google 自己在接受环节拒
- **内层=母号子页**（`state.masterView`）：`#master-card` 信息卡 = 面包屑返回 + 母号徽章/状态 +
  母号级操作（邀请/链路/关支付走 data-act 契约）+ 导入子号/挂载子号/解除全部；
  下面表格只有该母号的子号
- **搜索=全局扁平**：输入即退出子页（`#q` oninput 清 masterView），母子混排否则子号永远搜不到
- **进出子页必清空选择**——跨层批量事故的保险丝
- **批量作用域铁律**：勾选用勾选；空选=**当前可见行**（buildRows），绝不发空 ids 给服务端
  （/api/batch 空 ids 语义=全部账号，钻取模型下会穿过层级打到看不见的号）
- **批量按钮按上下文显隐**（data-ctx 属性）：master 层有 批量邀请/一键链路；
  child 层有 批量接受邀请（familyaccept 本就在 ACTIONS 里，纯前端补按钮）
- **导入层级纪律**：外层导入**只产母号**（mastersOnly 服务端强制执行）——角色选择器整行隐藏，
  行内结构子号行（缩进/段属/parentEmail）标死跳过+警告点名+预览可见，普通行一律成母号
  （独立号也只能从母号子页以外无路可进——standalone 仅剩解除挂载这一来源）；
  母号子页「导入子号」锁定 role=child + 归属母号（disabled 可见不可改），上下文提示条随 ctx 切换
- 母号被删/降级时 masterView 自动复位（loadAccounts 里修剪）

## 代理池（后加，原 Sidecar 基座没有）

- 数据：db.json 顶层 `proxies` 键，与账号同库同锁（分配是原子操作）
- **1:1 独占 + sticky**：一个代理同时只属于一个账号（多号共用出口 IP = 主动关联，
  比直连更糟）；已分配关系不被后续分配操作变动
- 导入：`POST /api/proxies/import` 每行一条，parseProxy 支持的全格式都行，按规范化 key 去重
- 自动分配触发点：① 账号导入成功后（非 dryRun）② 代理导入后 ③ 面板「补齐分配」按钮；
  逻辑统一是给所有无代理账号补，不只针对新号
- 生命周期：删账号 → 代理自动回池；删已分配代理/解绑 → 账号 proxy 字段同步清空（不留悬空）
- **子号不占代理**：有 parentId 的子号必走母号容器窗（sessionKeyOf → container:<parentId>），
  出口 = 母号代理；autoAssignChecked 跳过这类子号，且每次运行先回收存量子号绑定
  （unassignProxy 回池，out.reclaimed 计数）。无母孤儿子号（sessionKey=自身 id 开窗）照常分配
- **指纹浏览器环境 = 原始代理**：ads/roxy 环境直接配账号 proxy 原文（Roxy 主机直连二级出口）。
  链式中继（ensureRelay：本机 relay → 一级 upstream → 二级 exit）**不进浏览器配置**，
  只给 Node 侧协议调用用（antigravity.js chainTunnel、checkProxy/checkProxyGeo 的 upstream）
- 时区/语言是环境层属性：ads 模式 Roxy 环境 `automatic_timezone:'1'` 自跟代理 IP，
  账号级 acc.timezone/locale 只作解析参考；表格不再单列「时区/语言」列（指纹格内已含）
- 体检：`POST /api/proxies/check` 5 路并发，结果落盘 status/info；已分配代理的结果
  会同步进账号 proxyInfo
- 面板：顶栏「代理池」弹窗全量管理（统计/导入/体检/解绑/删除）
- store.js 测试夹具注意：写 fixture 必须带 `proxies: {}`，否则首次 loadDb 触发迁移落盘

## 后加的功能（原 Sidecar 基座没有的）

- **`GET /api/export-text`**：`----` 文本格式导出（email----password----recovery----totp），
  支持 `scope=all|masters|children|standalone|by_parent&parent=<id>`
- **面板顶栏「导出」按钮 + 弹窗**：范围选择 + 复制全部
- **行内「2FA」按钮**：生成当前验证码并复制（后端 `/api/accounts/:id/totp` 原本就有，前端补了消费）

## 导入：角色选择器 + defaults 链路（2026-12-02 大修）

- 导入弹窗「导入为角色」：自动识别 / 全部母号 / 全部子号 / 全部独立号；选子号出现归属母号下拉
- 优先级：**行内结构（[母号]/缩进/R4 顶格升格）> 选择器 defaults**——选择器只作用于无结构的行
- 关键不变量：`parentId ≡ idForEmail(parentEmail)`，makeAccount 统一推导，不要在别处各算各的
- 教训（五个环节曾全漏 defaults 驱动）：outcome 循环顶部必须一次性算 effRole/effParentEmail/effParentId，
  parentId 推导 / 冲突检测 / 存量更新 / 自动建母号 / 母号升级 全用 eff*；master/standalone 行绝不贴 parentEmail

## 账号详情抽屉 + 行精简（2026-12-02）

- **行内按钮 12 → 3**：启动/关闭（按 live 切换）+ 登录 + 详情；其余全部收进左侧抽屉
- 抽屉数据：`GET /api/accounts/:id`（带 secrets）现取；SSE account 事件触发 refreshDrawer
- 动作分发：行与抽屉共用 `sharedActionClick`（data-act/data-adopt/data-release/data-totp 契约），
  复制走 data-copy-key（密钥不进 DOM 属性，从 drawerState.acc 取）
- 分区：操作(分组) / 家庭组(含成员名单) / 付款资料 / 订阅 / 账号信息 / 代理 / 指纹 / 统计历史；
  侦察三分区仅母号渲染
- **proxyInfo 真实形状 `{ok, exitIp, country, ms, error}`**；fingerprintSummary 形状
  `{platform, screen, cores, memory, gpu, timezone, locale}`——别凭想象写字段

## 订阅侦察（inspect.js probeSubscription，双源实证校准）

- 源1 `myaccount.google.com/subscriptions`：Google 托管订阅。卡片=名字行/类型行/"Renews on X"，
  抓续费行，name=i-2 type=i-1
- 源2 `one.google.com/home`：AI Ultra/Pro 套餐（不进 subscriptions 页）。"Current plan" 后短行拼名，
  "Member since X"=开通日；**续费日看同窗 YouTube Premium（同计费周期）**
- evidence 数组留原文便于再校准；manage-membership 是懒加载 SPA 抓不到东西，别走那条路

## 家庭邀请 xN05r 假成功坑（2026-12-05 jcjhgb5664 实证）

**HTTP 200 + wrb.fr 非空载荷 ≠ 邀请成功**。服务端拒绝（冷却/上限类）也是 200，
内层 per-email 结果码形如 `[null,null,[["email",[39]]]]`——`[39]`=拒绝码，
邀请根本没产生。旧判定只查 200+非空，曾把拒绝判成已发出并误标子号 inviteState=sent。

`inviteViaRpc` 双重判定：① 解 wrb.fr 双重编码载荷提 per-email 结果码（报错详情用；
已知码位 `39`=拒绝、`6`=邀请前置状态不满足——**12-12 结案：根因是未打 B3vhdd 预热**。
UI 进 invitemembers 页先打 `B3vhdd`（`[null,null,["v2",18,null,["googleaccount"]]]`）在服务端
登记邀请会话；冷发 xN05r 对**任何邮箱**（含不存在的假地址）一律码 6，曾误诊为邀请方限流。
inviteViaRpc 现发前先打 B3vhdd（同载荷即刻返回真邀请记录）；码 6 另覆盖真去重（重发已挂
邀请的邮箱同码）。`17`=SZ903d 非受邀账号兑换（promo token 兑换侧锁被邀请人，
「借链接入组」方案已证死）；② **权威复核 = 渲染态 DOM**——
发后轮询 details 页 `a[href*="family/member/"]` 锚点（含 i=待处理 / g=已入组）找该邮箱。

**family/details 的 SSR 是彩票，别信（2026-12-11 fyv3827 实证结案）**：邀请条目由客户端
取数渲染进 DOM，**SSR HTML 时有时无**——同一时刻 `fetch(details)` 文本 0 条 i 锚点、
渲染 DOM 2 条；发送后 0.9s×3→~23s 任意窗口都可能没有 →「真发出」被判「未生效」→
重试烧邀请额度。`inviteViaRpc` 复核、`listFamilyEntries`（doFamily 发送前 pending/member
检查、familycancel、familyremove 名单）已全部改走渲染态 DOM；xN05r 非 0 结果码只给
2 拍短窗（6=已邀请去重，条目本就在），无码给 8 拍 ~30s。

## 家庭接受/邀请复核实证（2026-12-11 dwedssd4→q4ckww/dwf9u7xg 抓包结案）

**xN05r 邀请复核窗口**：条目落进母号 details SSR 要十几秒——0.9s×3 曾把真发出的邀请
误判「未生效」→ 重发 → 子号挂 N 份重复邀请。现 ~23s 轮询；显式拒绝码（errCode/非 0
per-email resultCode）短路不白等。`doFamily` 发送前先用 `listFamilyEntries` 查
pending/member——已有邀请/已入组跳过不发（邀请有频率额度，省额度）。

**SZ903d 接受 wrb.fr 双形状**：
- 成功 `[[["<rwd>",300]]]`（嵌套数组带回执）
- 拒绝 `[null,null,<code>]`，`code=7` = **子号当前 IP 国 ≠ 邀请人账号国**
  （"您与邀请人似乎不在同一个国家/地区"，join/error 页有本地化原因，可 fetch 取证）
- 复核只认**本 token** 的 promo 消失（多邀请并存时别的链接还在不算没生效）
- UI 流实证：pending 页 `a[href*="join/promo"]` → join/t 确认页点「加入这个家人群组」
  → `family/join/success|error` URL 即权威结果（先于文案判定）

**国家检查 = 子号请求 IP 国 vs 邀请人账号国**（单边比对）：全窗 SG 直连时母号(US 账号)
邀请子号全部 code=7 拒；池窗换美国出口后同 token 同载荷一发进组。**教训：迁移部署
必须带代理池**——Roxy env `protocol:noproxy` = 走宿主机 WAN（本项目即 SG AWS），
账号国(US)与出口国(SG)不匹配会在家庭组/风控上连环翻车。

**代理分配铁律：绑窗不绑子号**。role=child 永不直分代理——一个池容器装多号但只有一个
出口，子号出口=所在容器出口。母号/独立号一人一绑（maxPerProxy 可复用），池容器
`bindProxyToPool` 独占 1:1；`autoAssignChecked` 对 child 全量排除+存量回收。
抓包脚本：`scripts/capture-family-accept.mjs <email> [--accept --idx=N]`（CDP 录
batchexecute+promo 点击链），`scripts/probe-family-state.mjs`（家庭实况探针）。
## 家庭成员移除 familyremove（2026-12-03 协议化）

**协议优先**（`family-proto.js#removeMemberRpc`）：rpcids=`Csu7b`，inner=
`[[null,null,["v2",18,null,["googleaccount"]]],"<memberId>"]`，memberId=family/member/g/<id> 数字。
逆向方法：UI 流程跑生产任务 + CDP 抓包器录 batchexecute（nynpwsqimyz 录链）→ 裸发复刻
（kutvjtcqvwzn4 服务端复核真消失）。**免 rapt**——新鲜登录态本身即强认证（抓包 URL 里的
rapt 参数是 UI 重验证门产物，非必需）；协议失败回落 UI 流程（自动过密码+TOTP 门）。
memberId 解析：href 末段优先，缺 href 用 listFamilyEntries 按名字/邮箱匹配。

**Csu7b 假成功坑（2026-12-12 fyv3827 实证，已修）**：`200 + wrb.fr 非空载荷 ≠ 移除成功`——
与 xN05r 邀请同病，服务端拒绝/未生效也回非空载荷，旧判定只看 hasResult 就报"已移除"，
子号被误标踢出但服务端成员纹丝不动。现 `removeMemberRpc`/`cancelInvitationRpc` 与邀请同规：
发后**渲染态 DOM 复核**轮询 details 页 `family/member/g|i/<id>` 锚点消失才认成功
（0 个成员锚点=名单未渲染不算证据，至少 1 个锚点才可判消失；`[null,null,<code>]` 拒绝形短路）。
另：`doFamilyRemove` 入口 `listFamilyEntries` 空名单会喂给"实况否决"/`not_in_family` 幂等分支
造成假成功（RPC 根本没发）——有鉴权却 0 行时现重扫 2 次再信，仍空只 warn 继续。

## 同步家庭成员 familysync（2026-12-12 独立动作）

从 inspectMaster 综合侦察拆出的单件动作：只刷新 `inspect.family`（家庭态+成员名单+待处理邀请），
不跑 payments/subscription、不重登。**成员存在性权威 = 渲染态 DOM**（listFamilyEntries，含
重扫兜底）；proto 探测只取 state/sharing/detail/SSR 邮箱——DOM 有 proto 无按 DOM 重建、
DOM 无 proto 有判僵尸剔除、缺邮箱走 probeMemberEmailsRpc 成员页补抓。
产出 `family.domVerified`（DOM 复核通过与否）+ `family.invitations`（待处理邀请名单）。
只允许母号/独立窗独立号：池内账号无独立窗，details 恒按 authuser=0 会读成同池别人的家庭。
入口：母号信息卡「同步成员」+ 抽屉家庭组区「同步成员」（data-act=familysync）；
代理策略归只读档（PROXY_OPTIONAL）。

### 旧 UI 流程（兜底路径，2026-12-02 实证校准）

- 流程：details 页成员锚点 `family/member/g/<id>` → 成员页点 Remove member → **重验证门**
  （challenge/pwd → challenge/totp，rapt 有效期内部分或全部跳过）→ `family/remove/g/<id>` 确认页点 Remove
- **重验证门循环的坑**：点 Next 后必须 `waitForURL` 离开本关——跳转途中 URL 未变会被误判成
  新一关重复填码，撞导航上下文报 fill 失败（实际已成功）
- `firstVisible` 返回选择器字符串不是元素，填值用 `fillFirst`（踩过）
- 成员详情页有成员**邮箱**（名字下一行）——reconciliation 数据源，尚未采集
- 复核不依赖中间 UI 文案：点完 Remove 回 details 页重扫锚点确认成员消失
- 参数：`params.memberName/memberHref`，href 精准优先（inspect.family.memberRefs 供弹）；dryRun 走到确认页为止
- 成功后自动重跑 probeFamily 合并进 inspect（保留付款/订阅）

## 补充子号资料 supplement-child（2026-12-02）

- `POST /api/accounts/:id/supplement-child`：把家庭成员纳管为系统子号。upsert 走 importAccounts
  （`email----pass----recovery----totp` 单行 + defaults role/parent），然后 patch inviteState='joined'
  ——人家本来就在家庭里，不需要接受邀请流程
- 防御：目标是母号拒绝降级；已挂别的母号拒绝抢；母号自己拒绝登记
- probeFamily 邮箱富化：manager 态逐个访问成员详情页抓邮箱进 memberRefs[].email
  （顺序+全容错，~4s/成员，仅登录后侦察跑一次）。**这是成员↔子号对账的关联键**
- **成员邮箱 SSR 正则 = 全错配（2026-12-14 结案）**：成员详情页 SSR HTML 全文正则抓到的是
  账号切换器弹层/内嵌名册的邮箱串——每个成员页返回同一串，`find(非母号)` 必撞第一个
  → 全员显示同一邮箱（zeolrgqdxuaq 案家族二次复发）。SSR 提取已从 probeFamilyProto/
  probeFamily 两路移除；统一收口 `probeFamilyFast` → `probeMemberEmailsRpc`
  （逐页导航 ~3s/成员，[role=main] 唯一可见叶子邮箱=唯一可信）
- **拉入即同步（2026-12-14 用户裁决）**：子号 `familyaccept` 判 `joined` 后自动给母号
  提交 `familysync`（`params.withSubscription` 顺带刷 `inspect.subscription`）——
  子号「共享·X」徽章读母号 `family.sharing`+`subscription`，加入即刷新不等下次登录侦察；
  队列已有本母号 familysync 则去重跳过（批量接受不连发）
- **待处理邀请 UI 对账**：`inspect.family.invitations`（familysync 产出，渲染态 DOM；
  DOM 探测路径也顺带提取 i/ 锚点）在抽屉家庭组区渲染，受邀邮箱 normEmail 命中系统子号
  → 行内「接受邀请」按钮（familyaccept，不重发邀请）；未纳管仅展示
- **抽屉成员行按 memberRefs 直渲**（2026-12-14 dwedssd4 实证）：旧版用 members[] 名字
  回查 refs，占位名「Member」重复时每行命中第一个 ref → 全员错配同一邮箱。
  `probeMemberEmailsRpc` 现返回 `{emails, name}` 连真名一起抓（[role=main] 首个可见标题），
  占位名成员自动补真名——成员↔子号对账关联键更牢
- 抽屉成员行：邮箱匹配到系统子号显示「已纳管」，否则给「补充」按钮开弹窗
  （粘贴整行自动拆分四字段，memberName 落 label）
- 实证：5 个成员邮箱全部抓到（多数就是名字连写 @gmail，典型批量号特征）

## 数据迁移

`node scripts/migrate-from-foogle.mjs [--db=路径] [--dry-run]` — 把旧版 SQLite `accounts.db`
翻译为 JSON 整树载荷走 `importAccounts()` 入库。role: parent→master / child→child，
未归属子号→standalone，note→label。

## 验证基线

- `node scripts/test-parser.js` 114/114 · `node scripts/test-totp.js` 36/36（离线）
- sidecar 模式在 macOS 真实拉起 Chrome 154 + CDP 接管已冒烟通过（2026-12-02）

## 身份比对铁律：sameGoogleAccount（2026-12-03 naoki19730528 实证）

**Gmail 用户名点号无意义**：`naoki.19730528@gmail.com ≡ naoki19730528@gmail.com`。
Google 界面/probe/jar/userinfo 返回的是注册规范形态（常带点），导入文本常不带点——
裸 `===` 比对会把**同一个号**误判「账号不一致」拒落盘（登录明明成功了却不存 storageState）。
加号后缀同理无意义；googlemail.com ≡ gmail.com。

凡 Google 侧取证邮箱 vs 库内账号邮箱的比对，**必须**走 `src/util/gmail.js#sameGoogleAccount`。
已覆盖：login.js 收尾/预检/监听/容器名单、agauth 串号拒存、container-identity（浏览器内函数
是内联同款逻辑——playwright 序列化不能闭包引用模块，两边必须同步改）、runner 核对/台账/
familycancel。非 gmail 域不动点号（canonical 对它们是恒等 lowercase），所以全库通用零风险。

## 子号池容器集群 v2（2026-12-07 母号容器废除，用户裁决）

**模型**：母子两条独立线。母号 = 一窗一号（不变）；子号 = 池容器集群（一窗≤10号，超容自动开新窗）。
**母号不再关联任何子号容器**——`container:<parentId>` 路由、childrenProfileId 环境、
ensureChildrenEnv 前置创建、childenv 动作全部废除（childenv 现在直接返回退役说明）。
母子关联（parentId）仍在但只是组织标签：决定家庭邀请/移除配对，**在子号页勾选「划分母号」批量关联**，
不再经导入结构。登录/解锁/接受邀请等一切浏览器动作永远在池容器执行。

- **两页拆分**：导航 母号/子号 两个 data-kind 共用 page-accounts 表格机械（state.kind 过滤），
  钻取层级（masterView/子号操作台/母号信息卡）整体废除。跨页必清空选择（批量保险丝）
- **导入两条线**：母号页导入=纯母号（mastersOnly），子号页导入=纯子号（角色锁定+自动入池），
  childStorage 选项废止——子号别无选择恒定入池
- **扫描池化**：containerscan 对子号跑=扫所属池容器（pool:<id> 窗），对账池成员（poolContainerId 匹配）；
  对母号跑=拒绝引导。 reconcileContainerSessions 母号对账仍是遗留路径，池扫描走函数内联对账
- **迁移实证**（scripts/migrate-to-pool.mjs，须停服跑）：63/63 零失败入池，
  7 容器分布 6×10/10+1×6/10；Roxy 侧 xxx [children] 窗本体未删（配置不花钱，客户端批量清）
- **遗留**：shellunlock 母号工作台注入已中性化（不再重建母号容器），
  池内 authuser 槽位靶向是已知缺口——多会话池窗里 shellunlock 可能撞错 u/N 槽

- **硬容量 10/容器**：Google 单浏览器登录会话上限。`ensurePoolSlot` 找有容量的容器，
  全满自动 `createPoolContainer` 新开（建窗+绑代理+注册十几秒）
- **会话上限故障转移（2026-12-14 实证）**：POOL_CAPACITY 记的是**分配数≠真实会话数**——
  幽灵会话/历史登录残留也占 Google multi-sign-in 槽位，分配没满 Google 侧已拉满。
  AddSession 撞 "You are already signed in to the maximum number of accounts" 页 →
  `loginGoogle` 回 `session_limit`（上限页唯一的 "Click Here" 是签出全部会话，**永不点击**）
  → `doLogin` 故障转移：`markPoolFull` 标满 → 子号改派别池（ensurePoolSlot 跳过 `full` 池，
  无则 `createPoolContainer` 新开）→ 本任务占新池 busyContainers 键原地重试（最多 2 跳）。
  已标满的池再次登录短路直走改派不再撞墙；既有会话不受影响，clearPoolFull 可手动解除。
  改派失败/新池繁忙 → 子号落 `error`+statusDetail 说明，**不判死**（号没问题是池满）。
- **代理独占**：容器创建时 `bindProxyToPool` 从代理池挑完全空闲代理 1:1 绑定
  （`assignedTo=['pool:<id>']`）——容器内子号共享出口不可避免，**容器之间出口互异**（用户裁决）。
  池独占代理对账号分配视为占满（server.js 自动分配已适配），池子号不分配个人代理
- **Node 协议调用出口**：agauth/agprobe/refresh/export 等非浏览器 HTTP 也必须与池窗同出口，
  统一走 `store.js#effectiveProxyOf`（个人代理 → poolContainers[poolContainerId].proxy → 旧母号代理兼容）；
  只回退 parentId 会漏 pool 代理，`chainTunnel(null)` 曾炸成 `Cannot read properties of null (reading 'host')`（2bs5ud156 实证）
- **路由**：`sessionKeyOf` 池优先——`poolContainerId` 在身 → `pool:<poolId>`，
  否则才回落 `container:<parentId>` 母号容器旧模型。池伪账号（poolPseudoAccount）
  id=`pool:<poolId>`、自带 dirId/proxy/fpSeed，openProfile 全程复用容器语义
- **注册表**：db.json 顶层 `poolContainers` 键，与账号/代理同库同锁。
  测试夹具必须带 `poolContainers: {}`（同 proxies 的迁移落盘坑）
- **角色闸门**：母号不可入池（assignChildToPool 拒绝）；独立号放行（未分组子号候补）
- **导入**：`childStorage=pool|master`（默认 pool），仅对本批**新增**子号生效——
  updated 重导入不动存储归属。分配异步（建窗慢不阻塞导入响应），结果走日志
- **API**：`GET /api/pool` 总览（容器+占用+成员）；`POST /api/pool/assign|unassign`。
  出池只清 poolContainerId 不动会话——回落母号容器/独立窗旧模型
- **会话迁移的现实**：子号从母号容器迁入池后，原容器里的登录态**不会跟着走**——
  池窗里是新世界，需要重新登录。这是架构事实不是 bug
- **活体实证**（bcfad6e）：容量调 2 填满后第 3 子号自动开出 pool-2；
  pool-1/pool-2 出口 96.62.118.161/.155 互异；launch 正确路由池窗（owner=pool-1）
- **已知边界**：parentless 池子号的 shellunlock 走普通路径（无容器工作台 authuser 槽位管理），
  多会话池窗里可能撞错槽——分配给母号后走工作台路径即正常。池级 containerscan 未实现
  （扫描入口仍按母号容器），池内会话靠单号动作时 verifyContainerAccount 逐号核验

## 注意

- `data/db.json` 明文存密码，不要提交到任何仓库
- 明文密钥不出现在日志：TOTP 相关落盘只存 keyHex/码前两位

## 账号推送（2026-12-14）：凭证推到外部号池

- `src/push.js` + `config.push.targets.<id>`：每目标一键，`type` 决定请求契约，`format` 决定凭证格式。
  第一目标 `matrixrouter`（契约实证见 MatrixRouter-handoff/api-notes.md）
- **契约**：`POST {base}/admin/oauth/antigravity/import`，`x-admin-token` 头鉴权；
  body=`{refresh_token, label:email, proxy?, auto_provision:{group}, project_id?}`（group 设置页可选 shared/private，默认 shared——2026-12-14 用户裁决）。
  `GET {base}/admin/oauth-accounts` 返回已入库名单（兼容数组/data 双重包装）
- **交接纪律**：①先拉名单按 email/label 去重，拉单失败绝不按空名单继续推（防重复建仓）；
  ②HTTP503/非 JSON = 网关无活服务，整批停推不归因账号；③duplicate/409 不算失败；
  ④日志不落 refresh_token/token 原文（推送结果只记 ok/remoteId/error）
- 代理取 `effectiveProxyOf`（账号直绑→池容器→旧母号），规范化 `proto://u:p@h:port`；
  `acc.agy.unlock.project` 存在时捎上 `project_id`
- 结果落 `acc.push.<targetId>={ok,remoteId,providerId,error,at}`（publicAccount 白名单已透）
- 端点：`GET /api/push/targets`（token 不透出）· `POST /api/push/probe`（表单值优先，先测后存）
  · `POST /api/push {target,ids,format}`。UI：工具栏「推送」弹窗（勾选账号，无授权自动列跳过名单）

## 指纹浏览器集成（2026-12-02，Roxy/AdsPower）

- `browserMode: "ads"` = 远端指纹浏览器模式。provider 运行时挑选：**roxy 优先**（`config.roxy`），否则 adspower；两模块导出同名接口（`src/roxy.js` / `src/adspower.js`）
- **Roxy 关键事实**：`token` 头鉴权；workspaceId 先查 `/browser/workspace` 缓存；窗口=dirId；**`open` 的 `args` 必须带 `--remote-debugging-address=0.0.0.0`**——Roxy 用原生 Chrome 内核该参数生效，绑全接口后 LAN 直连调试端口；AdsPower 改版内核会封死此参数（这就是 AdsPower 路线被放弃的原因）
- Windows 防火墙需放行动态端口段：`netsh ... localport=49152-65535`（一次性，已配）
- AdsPower 遗留：portproxy 转发规则还在 Windows 上（39101-39150），如回退 AdsPower 可用；其 active 接口只有 v1 GET 形态
- 账号字段 `adsProfileId` 存窗口映射，两 provider 不兼容（换 provider 要清掉重建）
- ads 模式跳过 stealth 注入和 CDP 时区对齐（指纹/时区全归指纹浏览器管，双注入会打架）

## 代理体系 v2（2026-12-02 链式代理时代）

- **1:N 绑定**：`config.proxy.maxAccountsPerProxy`（默认 3，设置页可调）；`assignedTo` 是数组，
  读侧一律走 `normalizeAssigned()` 规格化（兼容旧版单值字符串，无显式迁移）
- **分配必体检**：`server.js#autoAssignChecked` 取代裸分配——候选代理先链式拨测出口，
  通了才 `bindProxyToAccount`（锁内原子绑）；一次运行内体检结果缓存（一条健康代理绑 N 号只测一次）；
  死的写 status=fail；`exhausted` 非空 = 提示用户补代理。触发点：账号导入/代理导入/手动补齐
- **链式代理**：`config.proxy.upstream` = 一级出口（可选）。两级 socks5/http 任意组合：
  `proxy.js#chainTunnel`（第一跳终点=二级 host:port，在其流上做第二跳握手）
- **中继模式**：浏览器只认单代理 → `chain.js` 在 mac 起无认证 socks5 中继（0.0.0.0），
  Roxy 窗口填 `socks5://<mac-lan-ip>:<port>`；同一二级代理多号共享一条中继；
  `lanIpTowards` 用 UDP connect 路由探测（TCP 版本连不上对端 80 是错的）
- **socks5Tunnel 的深坑（已修）**：服务器把多段响应合在一个 TCP 包推来时，朴素 readN 超读吞字节
  → 挂死。现在是带残量的缓冲读取器，且握手完成必须拆泵否则隧道数据被吞。
  这个 bug 意味着旧版 socks5 体检对真实代理从来没工作过
- 实测：直连美国二级超时（国内 premise 成立）→ 链式 1879ms 连通，窗口出口 = 二级 IP

## 插件屏蔽（QR 短信降级助手 vs Google「浏览器不安全」）

- 机理：Roxy `open` 的 `args` 每次启动现算，加 `--disable-extensions` 全禁扩展（不在官方屏蔽清单）；
  「禁用」不需要反向操作——下次正常开窗不带这个参数即恢复
- 触发：母号（role=master）**全程**禁用；`/login/i` 族动作（login/watchlogin）**当次**禁用
- 复用闸门：login 动作遇到带扩展的存活会话会关掉重建（`runner.js` ensureSession 插件闸门），
  session.noExt 记录本次开窗状态

## 登录后行为 + 母号状态侦察（2026-12-02）

- **login 成功一律留窗**（runner doLogin keepAlive=true）：窗口是后续操作的工作台；
  失败仍按 keepBrowserOpenOnError
- **母号登录成功自动侦察**：`src/google/inspect.js` 纯只读，导航家庭详情页+付款设置页，
  以「邀请家庭成员」「关闭支付资料」按钮的存在性反推状态（与 family/payments 自动化同源文案），
  结果存账号 `inspect` 字段 {family, payments}，UI 母号行渲染徽章
- 侦察选择器已用真实母号校准（2026-12-02）：**满员家庭没有邀请按钮**，主信号是角色行
  「Family manager/家庭管理员」，成员=独立一行「Member/成员」，名字取其上一行（逐行记索引，
  indexOf 对重复文本全命中第一行）；付款无资料跳 /home/signup（URL 信号优先于按钮）
- server.js 账号序列化是**逐字段白名单**：账号新增字段要出 API 必须在那里登记（inspect 曾因此丢失）

## 反重力（Antigravity）封禁检测（2026-12-02）

**判据（社区实证，勿改宽）**：封禁信号只在数据面推理端点暴露——
`POST daily-cloudcode-pa.googleapis.com/v1internal:generateContent`（兜底 cloudcode-pa）。
控制面（loadCodeAssist/fetchAvailableModels）对封禁号仍回 200，gemini 网页版同理不可用。
- `src/google/antigravity.js`：OAuth 常量（官方 installed-app 公开 client）+
  refresh→access→最小推理探针。分类铁律：2xx+`"candidates"`=clean；
  403+TOS 文案（violation of terms of service/tos_violation/submit an appeal）=banned；
  403 含 validation_required/verify=unknown（挑战≠封禁）；429/5xx/401=unknown。
  **宁 unknown 不误判 banned**——测试钉在 classifyProbeResponse 的 10 条用例上。
- `src/google/agauth.js`：浏览器内授权流。auth URL 用 `prompt=consent`（保证返 RT）+
  `redirect_uri=http://localhost:51121/oauth-callback`——回调页必然加载失败
  （本机/Windows 都没监听），code 用 request 事件 + url 轮询双保险截取。
  信封体对齐官方客户端：{project,model,userAgent,requestId:agent/…,request{…}}，
  UA=`antigravity/hub/2.36.0 (aidev_client; os_type=darwin; arch=arm64; cl=1031268331)`。
- 动作：`agauth`（浏览器，需登录态，拿 RT）/`agprobe`（内部判据：loadCodeAssist 取 tier/project → refresh→access→最小推理请求）/
  `gcpunlock`（统一「解锁GCP」：先 agprobe，已通则直返；Verify/eligible 才走 Cloud Shell+QR；人工确认后最多 agprobe×3，首发成功即停）。
  QR 扫码走独立页 `/qr/:accountId` 或扫码台 `/qrc`，列表只渲染链接。
  **无倒计时无自动换新（2026-12-12 用户裁决）**：码失效由操作员看手机反馈手动「换一张」
  （`refreshRequested` 旗标，runner waitForManual 900ms 轮询即响应，仍计入 `QR_REFRESH_LIMIT`=3 上限）。
  **换码=全量重拉（2026-12-14 用户裁决）**：不信旧 gate 的 Verify 态——regenQr 先关旧挑战页，
  gate 页重导航回 shell 首页，重走 provisioning→Verify→挑战页完整流程（`driveGateToVerify`
  提取共用，初次/换码同路径）；终态直出 clean/disabled。重拉途中外部改态（终止/清扫）
  走 aborted 不复活 manual_qr。
  页面也不轮询——`/qrc` 与 `/qr/:id` 全靠手动「↻ 刷新」，认领续租是唯一保留的静默后台请求。
  **例外=转发态限定轮询（2026-12-14 换码提速）**：任一卡片/单码页处于 换新中(refreshRequested)/
  复核中(manual_checking)/已确认待探测(manual_confirmed，仅 /qr/:id)/生成中(manual_qr 且无图)
  时 2.5s 自动跟刷，全部落定或超时（台页 120s、单码页 180s）即停——闲置仍零请求。
  换码链路提速：waitForManual tick 1500→900ms 且 refreshRequested 旗标先查后跑 pageText；
  waitChallengeTab 先查后睡 600ms 粒度（原先睡 1500 白等一拍）；shot 抠码 450ms×30（预算不变粒度加倍）。
  「换一张」端到端 ~15-45s（重拉整流程含 provisioning），页面自动跟出免再点刷新。
  **挑战 tab 治理（2026-12-14）**：曾无限制开 tab 永不关——异常路径跳过 closeChallenge、
  重启遗留孤儿、旧 regenQr 只关 curCh 一个。现 `runner.qrChallengeTabs` Map&lt;page,accountId&gt;
  记归属 + 每 context `__qrBirth` WeakMap 记 page 出生时间；
  清扫=挑战URL ∧ 无主 ∧ 两判据任一：①出生>30s 或无记录=重启孤儿 ②`page.opener()`
  血缘=我们的 gate/挑战页亲手开出的页（无视年龄——Verify 双开事故专收）。双拍（1.8s）确认后 close。
  **Verify 一次点击产 2 个新页（2026-12-14 用户实证）**：QR 挑战页 + 一个 shell.console
  中间页——后者不匹配挑战 URL 不进归属表，曾每次换码净 +1/+2（旧 gate 同留）。
  修法：driveGateToVerify 返回点击前快照（pages），shot() 抠图落定后把「点击后新生、
  非挑战页、opener=我方页」的多余 tab 全部 close——并发 job 的新生页 opener 是它家页不误伤。
  挂点：进场先扫、chPage/fresh 即认领、**换码先关旧挑战页再重拉**、
  finally 关本号全部+再扫。30s 宽限+归属表保护并发 job「Verify 刚开 tab 未认领」的
  前夜——池窗共享 context，绝不能盲关。
  **成功判定 = 挑战页状态变化**：waitForManual 盯 `unlocking` 文案/URL 跳走/tab 被关，命中即视为已扫码，
  免人工点确认。任何确认信号（自动信号 + 人工「已扫完」）统一进 `confirmScanned` 复核：
  入口即置 `shell=manual_checking`（两页面据此显示「系统复核中…」——不置时自动信号复核
  ~20s 窗口里扫码侧仍看陈旧「等待扫码」，2026-12-14 反馈断点修复）；人工确认再等 ~10s
  看挑战页变化（无变化主动重载 gate 页重评）→
  gate 终判看 Verify 按钮——**Verify 再现 = 解锁失败，顺手刷新新 QR 回 manual_qr**；
  **Verify 不再现 = shell 已解锁** → 记扫码归属 → `manual_confirmed` → job 内 submit gcpunlock 探测接力
  （探测复核不再由 qr-resolve 触发）。复核途中外部改态（终止/清扫）走 aborted 交外层终态分支。
  gate 检出 disabled 落 `shell=disabled` 终局。
  **身份扫码统计（db.qrStats）**：`{counts:{owner:n}, log:[…300]}`——懒初始化不进迁移
  （夹具缺键一读就迁移落盘会踩「dryRun 不写库」契约）。归属取 `shell.scanOwner`
  （qr-claim 认领落库，qr-resolve done 可覆盖，换新时 setManualQr 保留该字段）；
  计数口径 = 复核通过转 manual_confirmed，非点击数。`/api/qr-queue` 返回 `stats` 供页头徽章展示。
  **全量明细流水（2026-12-14）**：复核的每种结局都入账——log 条目带
  `{owner, email, at, result, detail, refresh, via}`，result=
  confirmed(通过·计数)/rejected(扫了但 Verify 仍在·换码)/failed(终局)/aborted(人工终止)；
  `recent`（末 20 条）渲染台页「扫码明细」区——谁扫了哪张码、第几次换新、判了什么全部可回放。
  `/qrc` 身份预设 `laos/bt/other`（`/qrc/<身份>` 直达），访客令牌也计。
  **渠道扫码按日统计（2026-12-14）**：`db.qrDaily = { 'YYYY-MM-DD': { <渠道userId>: n } }`，
  与 `qrStats` 同点记账（`qrSessionResolve` confirmed 分支）；独立账本的理由是 `qrSessions`
  只有 500 条会被裁，历史按日统计必须另存。按天封顶 800 天（`QR_DAILY_CAP_DAYS`）。
  **时区铁律 = UTC+8 固定**，走 `src/util/day.js`（`dayKeyOf` 先 +8h 再读 `getUTC*`），
  绝不用 `setHours(0,0,0,0)`——那跟宿主机时区走，部署到 UTC 机器「今日」会整体偏 8 小时。
  `startOfToday()` 也已改用同一工具。查询侧 `store.js#channelScanDaily({from,to})`：
  from/to 缺省=今天、倒序自动交换、非法退化为今天、区间最多 400 天；
  同时给 days[]（每日 total+按渠道拆分）和 channels[]（区间累计）两个维度 + grandTotal 全量累计。
  **老库兜底**：无 `qrDaily` 键时从现存 `qrSessions` 聚合一份临时视图，**只读不落盘**
  （保 dryRun 不写库契约）。接口 `GET /api/channels/scans?from&to`，channel 角色只看自己
  （days[].byChannel/channels/total 全按 req.user.id 过滤）。UI 在账号管理页扫码日报区，
  日期范围 + 今天/近 7 天/近 30 天快捷。**响应带 `today`（UTC+8 日键）**——快捷按钮必须以它
  为基准，用浏览器 `new Date()` 算「今天」会在操作员不在 UTC+8 时整体错一天（已实证：
  TZ=America/Los_Angeles 下本地还是 12-13，账本今天已是 12-14）。回归 `scripts/test-qr-daily.js` 13/13。
  **job 语义（2026-12-14 用户裁决）**：result.state∈{manual_qr,manual_checking,manual_confirmed}
  归 `job.state=review`（待核对）不判 failed——扫码等待/复核中=进行中，failed 只留终局
  （qr_failed/disabled/3 次换新耗尽）。execute finally 双闸收口：
  ①任务判负但 shell 仍挂 manual_*（异常/早期 return 没走 finishFailed）→ 归一 qr_failed+清截图，
  杀「待扫描」幽灵卡；②result.state=manual_confirmed → 补交 gcpunlock 探测复核——
  confirmScanned 内 submit 被 DUPLICATE_JOB 吞（本 job 还在 running），兜底轮 confirmed
  曾永远等不到复核。
  **3 连败≠终局（2026-12-11 用户裁决）**：探测面会误报——probe 3 次全败后**重拉一次 gcp 验证门**做权威判定：
  shell 页不再弹 Verify（转 clean）= 已解锁判成功；再弹 QR = 真锁（操作者可当场再扫，扫完回 manual_confirmed
  交下次复核）；TOS 禁用按 disabled 落盘，其余负向归 `probe_failed`。
  **waitChallengeTab 新鲜判定的坑（实证「换新点了没反应」根因）**：`isFresh` 第一析取项必须写成
  `excludePages ? !has(p) : false`——写成 `!(excludePages && has(p))` 时，缺 excludePages 的调用
  会把仍开着的旧挑战页（甚至池里别号的）当新鲜页秒返回，随后 closeChallenge 关掉它、对死页抠图
  永不出新 QR。调用点必须同时传 excludePages（现存挑战 tab 快照）+ preTls（覆盖 Verify 复用旧 tab 换 TL 场景），
  且 `fresh===curCh` 时跳过 closeChallenge。
  全部进 PROXY_REQUIRED_ACTIONS，探测/解锁走账号链式隧道（二级代理+一级出口）。
  **generateContent 必须回填 loadCodeAssist 的 cloudaicompanionProject**——空 `project` 会走企业 license 校验，
  个人号会撞误导性 `#3501 You do not have a valid license`（2026-12-11 2bs5ud156 实证）。
- 存储：账号 `agy` 字段 {refreshToken, authorizedAt, state, detail, checkedAt, unlock, shell, requestProbe}；
  RT 只在 secrets 视图下发（drawer 详情接口），列表视图只给 Boolean。
  **状态语义已收敛**：`unlock.state=unlocked` 或 requestProbe 成功 = 已解锁，并把 `shell` 归一为 `clean`；
  禁止再并列渲染「已解锁」+「云待验证」——`shell.verify` 对 unlocked 只是陈旧中间态。
- UI：列表行与抽屉「反重力/GCP」分区均有授权/解锁GCP按钮（RT 粘贴登记 POST /:id/agy-token）；
  解锁GCP需 `agy.refreshToken`；未授权=灰色禁用，已解锁=绿色禁用，未解锁/验证门/请求失败=红色可点。
  结果展示统一解锁状态 + HTTP status/ms/error msg；
  行级红徽章 `反重力封`（state=banned 时）、`掉授权`（state=unauthorized 时）。
- **掉授权标记（2026-12-12）**：refresh 返回 `invalid_grant`/`unauthorized_client`/revoked = RT 被吊销
  = OAuth 授权整体失效（凭证层，非封号）。`refreshAccessToken` 回 `rtRevoked:true`；
  `isRtRevokedError(text)` 统一判定。打标点：doAgProbe / doAgQuota / export-cpa 刷新失败路径
  → `agy.state='unauthorized'` + detail「授权已失效…需重新跑授权」；重新授权成功自动清回 'unknown'。
  伪状态筛选 `agy_unauthorized`（store.listAccounts + 状态下拉「反重力掉授权」）。
  agprobe 同任务内两探针共享一次 refresh（probeAntigravityRequest 支持 accessToken 直传）。

**踩过的坑（复现成本高，勿再犯）**：
- OAuth 同意页驱动绝不能含裸 `button[type="submit"]`——重验证密码页也是 submit，
  空字段盲点 = 密码页↔报错页死循环。重验证门（challenge/pwd|totp）要先于同意点击识别并填值；
  OAuth 全程在 accounts.google.com 上，passReauthGate 的"离开该域=过门"判据不适用，要 inline 写。
- 裸 socket HTTP 读到 `\r\n\r\n` 就 resolve 会丢响应体（Google token 响应 2KB 分段到达）。
  必须读到 close 事件 + 按 transfer-encoding 正经解 chunked。
- proxy-policy 测试夹具是动作契约：新增 runner 动作必须同步 REQUIRED/OPTIONAL 两表，
  测试已改为直接 import ACTIONS 对比，漏登记即红。
- **隧道握手等待必须有自 deadline**（2026-12-11 pool-8 实证）：connectRaw 成功后
  `sock.setTimeout(0)` 把 socket 超时关掉，socks5Tunnel readN / httpConnectTunnel 的
  CONNECT 应答等待若不自带定时器，遇到「接受 TCP 但握手不应答」的死代理（96.62.161.63:9824）
  会永久挂死——job 卡 running、busy 锁不放、QR 永远出不来。已修：readN/CONNECT 各带
  timeoutMs 定时器 + close 事件快速失败。

实测（mahammadrian796）：授权流密码→TOTP→同意→code→RT 全自动；
探测返回 403 TOS 原文 → state=banned，与社区判据一致。

## 解锁（onboarding）检测 + Cloud Shell 云检测（2026-12-02 后加）

「解锁」= 账号完成 Code Assist/Antigravity onboarding（onboardUser 绑 tier+project）。
判据是控制面 `v1internal:loadCodeAssist`：`currentTier`/`cloudaicompanionProject`
非空=unlocked；`allowedTiers` 非空=eligible（可一键 onboardUser）；全在
`ineligibleTiers`=ineligible（reasonCode: UNSUPPORTED_LOCATION/FREE_TIER_USER_NOT_ELIGIBLE）。
`v1internal:fetchUserInfo` 顺带取 regionCode。`probeAntigravityUnlock` 已并入
doAgProbe 一次双查，落盘 `agy.unlock`。onboard 状态只在 OAuth Bearer 后面，
cookie 无任何入口可查。

`cloudcheck` 动作（免 OAuth 的账号健康探针）：cookie 态访问
`shell.cloud.google.com/?hl=en`，分类器 `classifyCloudShellPage`（runner.js 导出）：
disabled（"has been disabled…/terminated due to"，Google 云服务级 TOS 封禁，与
反重力封禁同族旗标）→ verify（"Verify your info"/challenge URL，风控门即社区说的
「未解锁弹验证」）→ clean（留在 shell 域无标记）。**判定顺序不能换**：封禁页同时
带 "Authorize Cloud Shell" 正常文案，先判 disabled。子号容器窗 + authuser 寻址；
PROXY_REQUIRED；DEAD_GATE 成员。落盘 `agy.shell`。实测：已解锁两号 clean，
yezthjxbsu（被当代理烧过）disabled。

## 开启家庭组 + Google One 家庭共享（familysetup，2026-12-02 后加）

母号/独立号专属动作 `familysetup`（PROXY_REQUIRED、DEAD_GATE 成员、子号直接拒），
两步幂等，family.js 实证校准（yezthjxbsu 无家庭号全程踩过）：
- `createFamilyGroup`：details 页有管理员标记且无 a[href*="family/create"]=already；
  否则直达 `family/createconfirmation` 点 Confirm（直达已验证可行），直达失效回退
  完整链 details「Get started」→create「Set up a Family Group」→createconfirmation。
  创建是敏感操作，三处都可能撞 challenge/pwd|totp|selection——passReauthGate 全程覆盖。
  成功判据 = 回 details 页见「Family manager」。
- `enableOneSharing`：`one.google.com/settings` → [role="switch"]「Share Google One
  with family」，`aria-checked` 读状态。**点击用 evaluate 精确命中文本匹配的 switch，
  不能加裸 `div[role="switch"]` 兜底**——设置页有一堆无关开关，误点=改错设置。
  复核 = switch 重读 或 details 页「being shared」/a[href*="stopgoogleonesharing"]。
  没开关（no_plan）= 无 Google One 套餐/页面结构变化。
- 开启后自动重跑 probeFamily 合并 inspect（UI 家庭组分区显示「共享已开」chip）。
- 侦察增强：probeFamily 的 `sharing` 字段（on/off/unknown），details 页判据同上。

## 先容器后子号（ensureChildrenEnv，2026-12-02 后加）

导入语义：**母号的 childrenProfileId 环境先于子号存在**。`browser.js` 导出
`ensureChildrenEnv(master)`——ads/roxy 模式直接调 `adsCreateProfile` 建
「<email> [children]」环境（代理内嵌经 `resolveAdsProxy` 与 openProfile 懒建路径
完全同构：有 upstream 就起链式中继填本机 LAN IP）；非 ads 模式 skip（本地目录
启动时自建）。已存在 `childrenProfileId` 幂等返回。挂在两个导入点（都在
autoAssignChecked 之后跑，容器才能吃到母号刚分到的二级代理）：
- `/api/accounts/import`：items 里 role=child+parentEmail 的母号去重逐个 ensure，
  响应带 `childrenEnv[]` 汇报；失败只 warn 不阻塞导入（子号已入库）
- `/api/accounts/:id/supplement-child`：纳管前 ensure，响应带 `childrenEnv`

openProfile 的懒建路径保留作兜底（环境被删/老数据迁移时仍能自愈）。

`childenv` 动作（母号专属，PROXY_OPTIONAL/开窗级）：创建（幂等）+启动容器窗
（sessionKey=`container:<masterId>`，已开则置前），回读 jar 会话名单 +
名下绑定子号对照（email/inviteState/screen/inContainer/authuser）。
**语义边界**：容器 = 母号的预备子号池；母号的子号一定住容器，但容器成员
≠家庭成员——邀请进家庭是独立的 `family`/`familyaccept` 动作，导入子号从不
自动邀请。UI：母号抽屉「子号容器」分区（容器状态 chip + 创建/启动按钮 +
绑定子号清单带 inviteState/死号标记）。

**容器窗生命周期（2026-12-02 后）**：容器窗是共享工作台——
① ads 模式 openProfile 对在跑环境**优先 CDP 接管**（adsActiveEndpoint 拿端点，
窗口不闪、会话不丢），拿不到端点才退回停+启；② 复用容器会话的动作开**新 tab**
干活（runner.workPage，现有 tab 不被导航抢走）；③ 动作收尾**永不自动关容器窗**
（session.profileOwner 豁免，只认显式 close / 母号容器窗整体收）。

## 人机检测门禁与死号（precheck，2026-12-02 后加）

**运营规则**：子号登录撞人机挑战（captcha/二维码/需人工/被拦/密码错/号不存在）
= 账号已封死号，无任何使用价值。**模型 = 导入自证 + 运行中判死**：
用户保证导入的是活号，导入时不筛；任何凭据动作中途撞人机 → break + 判死归档。

- **模型**：`account.screen = {state:'ok'|'dead'|'unknown', reason, detail, checkedAt}`，
  仅容器子号使用；判死同时 `status='dead'`。
  `ok`=登录跑通过；`dead`=撞人机终局；`unknown`=证据不足。
- **判定来源**：`runner.markScreenFromLogin` 把 loginGoogle 结果翻译成 screen
  （SCREEN_DEAD_STATES = captcha|needs_verification|qr_challenge|sms_required|
  blocked|suspended|bad_password|no_account）。接入点：doLogin 容器分支 /
  ensureLoggedIn AddSession 补登 / doPrecheck。登录成功自愈写 ok。
- **break 语义**：容器子号的登录路径（doLogin/ensureLoggedIn/precheck）都传
  `opts.challengeWaitMs=0`——撞人机立即收口判死，不陪跑全局 300s 人工过码窗
  （login.js 的 cfg 加了 opts 覆盖；母号/独立号仍保留人工窗）。
- **门禁**：runner.handle 顶部，DEAD_GATE（login/familyaccept/payments/chain/
  watchlogin/qrdowngrade/agauth）只拦 `screen.state==='dead'` 的容器子号；
  未检测/unknown 不拦（导入自证）。precheck 与只读动作不在门禁内；
  standalone 子号（无母号）不适用。
- **动作**：`precheck`（必检代理）= 容器窗 AddSession 登录流复核工具——
  撞人机判死 / 跑通给死号翻案（screen.ok 解锁 + 落 logged_in）/ 无结论 unknown。
- **UI**：行级红徽章 `死号`；抽屉「人机检测」分区（仅容器子号）+
  登录检查组「人机检测」按钮。

**坑 / 调研存档（勿再走弯路）**：
- 官方库（google-auth-library py/js、oauth2l、workspace samples）**没有测活能力**——
  全是 OAuth 凭据体系（RT→AT、tokeninfo、ID token 验证），验的是 token 不是账号；
  Google 不开账号存活/登录挑战的公开 API。
- 自研协议探测不可行（2026-12 实测）：sl/lookup 已下线 → v3 走
  AccountsSignInUi batchexecute V1UmUe，要过 botguard+指纹+干净住宅 IP 三关；
  Clash 出口直连/有头 Chrome（navigator.webdriver）均秒拒（v3/signin/rejected），
  InputValidator 全段 sorry 页。2fa.fun 类第三方后端是共享额度排队服务，
  fbt_unavailable/rate_limited 常见，不宜入关键路径。
- 门禁只读 account 快照；死号翻案用 precheck 复检而不是手动改字段。

## 子号容器：串行登录与手动办理 Cloud Shell（2026-12-02 修订）

- 子号登录成功留窗，**不再自动排队 `shellunlock`**。母号详情「子号容器」的勾选/全选只取本母号的完整绑定清单，与首页搜索/选择独立。登录与 Cloud Shell 是两个显式操作。
- `POST /api/accounts/:master/container-batch` 只接受 `login` / `shellunlock` 和非空子号 ID 列表。先校验整批归属；同号同动作去重；运行前归属变化则不改走其他窗口。同一容器（含母号的 `childenv`）一次一个任务。
- 容器工作台只开自己的操作标签：已有登录会话不重登；没有则由持有人在 Google 官方页面登录，返回账号页或点「复核邮箱」后按邮箱复核。Cloud Shell 不代登录，身份验证在原页面由持有人完成。任务队列或抽屉可确认/跳过；最长等待 10 分钟。
- 仅在账号身份复核一致、用户确认终端可用、无禁用或验证页时记录 `agy.shell` 的人工结果；不改 `agy.unlock` 或反重力封禁状态。容器批量入口不走旧的接码逻辑。工作台的开窗、跳过或失败只反映在任务上，不覆盖既有登录状态，也不对共享窗的其他标签做失败截图或 DOM 快照。
- `src/browser.js#profileTarget` 以字段与会话键区分子号容器和母号本人窗口；母号先点「启动容器」也不可把它登记成母号个人窗。外部共享 `attach` 上下文不作为独立容器处理。

## 子号行登录的会话复核（2026-12-02 晚）

- 子号行 `login`（非母号抽屉批量）及详情 `verify` 用 `src/google/container-identity.js` 在一次性标签访问指定邮箱的 My Account。`authuser=<email>` **只用于寻址**；凭据是 HTTPS 官方账号页顶部可见的当前账号控制项内的完整邮箱。实证：旧连续名单仅 1 项，但目标实际在 `/u/2/`。
- 复核不是新登录；不更新 `lastLoginAt` 或登录成功/失败计数。当前身份不一致、重验证、加载失败：账号 `session_unconfirmed`，任务终态 `review`；不把部分名单、共享 Cookie 或正文邮箱当作目标号的成功/失败证明。历史失败不回写。
- 行登录新开任务标签，绝不回退到共享默认页。需要额外身份验证时停止；不把 TOTP 提交到通用电话输入框，不走二维码降级或接码。母号/独立号本人窗口及母号抽屉的原有行为不变；不触发 Cloud Shell。

## shellunlock 双路径（2026-12-03）

- **子号（容器工作台）**：`runContainerStep` —— 机械前置自动（`pushShellPreamble`：ToS 同意框勾选 →
  Start 点亮后点击 → provisioning → 点 Verify 门），**只有验证挑战本身交人工**（waitForOperator）。
  无门直通直接判 clean 不扰人工。教训：ToS 同意框未勾时 Start 是 disabled，盲点永远不推进，
  必须先勾框→回读勾选态（input.checked/aria-checked/mat-checkbox-checked）→等 isEnabled 再点。
- **母号/独立号**：`doShellUnlock` —— 全自动（同样的前置 + smsbower SMS 收码）。
- 行内「GCP验证」按钮与登录解耦，手动单发；submit 对子号自动注入 containerParent。
- **挑战 tab 排旧（坑）**：Roxy 窗口恢复会话会留着上次烧剩的 qrcode 残页（同 TL token），
  challengeToSms 必须只认 Verify 点击后新开的 tab（prePages 快照排除），否则抓到死 dsh。
- **QR→SMS 降级**：任何路径落回 challenge/iap/qrcode 一律 idv_xdevice=1 直跳收码页——
  比选择页点 SMS 选项可靠（无插件时该选项常隐藏，UA 伪装刷新甚至会直接跳成 QR 形态）。

## QR→SMS 武装链（2026-12-03 实证，关键）

- **idv_xdevice=1 跳转只是空壳**：表单渲染但后端无短信会话，提交必弹 something went wrong（RPC 错误 [13]）
- **真链路（插件 qr-sms-helper-edge 原版）**：QR 页提取 g.co 短链 → 展开取 begin URL → begin HTML 提 at(SNlM0e)/dsh(Qzxixc)/tl → RPC MypxBd(initiate) → GET consent 提 rid(UUID) → RPC YDtwf(modacintro)
- **移动 UA 是服务端硬门槛**：桌面 UA 展开短链直接被导 devicephoneverification/error；iPhone UA 才进真实流程。武装链必须 iPhone UA（CDP Emulation.setUserAgentOverride）
- **成功判据**：modacintro 响应必须含 `[3,null,4]`——无错误码≠成功（假成功坑过一次）
- **重复武装同会话 → initiate 错误 [3]**（可当日志解读：已武装过）
- **挑战页本身需 iPad UA**（插件规则1：accounts.google.com 全域含 batchexecute 提交），且 sec-ch-ua 要用 userAgentMetadata 一并覆盖否则 UA/客户端提示自相矛盾
- tl 提取兜底顺序：`key:'ds:0'…data:["…"]` → `ADG-xxx` → `'ds:0':{id:…,request:["…"]}`
- g.co 跨域 CORS 解法：同源 fetch `accounts.google.com/shorturl?ns=1&sc=<code>`（不用碰 g.co）
- 已实现：`qr-downgrade.js#armSmsChannel` + `container-workbench.js#downgradeChallengePage` 接线；
  TL 令牌判新鲜挑战（Verify 常复用僵尸 tab）；`__smsArmed` 防重复武装
- **定论（2026-12-03 端到端跑通）**：武装成功仍 [13] 的根因是**插件缺失**，不是号段。
  插件 declarativeNetRequest 的两个能力 CDP 复制不了：① 全域 iPad UA（含 batchexecute 提交）
  ② **物理删除 sec-ch-ua\* 头**（CDP 只能改 UA 字符串，客户端提示头照旧发=自相矛盾机器人签名）
- **正确路径=装插件**：shellunlock 不禁扩展（browser.js noExt 已去掉 isContainer 强禁；
  runner.js 有对称闸门：noExt 会话撞非 login 动作自动重建）。插件在岗时：
  选择页**点第二项 SMS**（用户实证指示）→ 原生 SMS 表单即可提交，武装链只是无插件兜底
- 插件在 QR 页注入悬浮按钮「⚡ 一键降级到短信选择框」——DOM 可找可点，是降级入口
- 实证：选择页点 SMS → smsbower 取号填入 → **6 秒收到码** → 提交 → state=clean 解锁

## scanless 槽位取证（2026-12-03，废逐槽扫描）

- **逐槽扫描（readSignedInEmails 遍历 /u/0../u/7）= 全部会话串门**，N 个子号批量任务扫 N 遍，
  死号连坐风险——用户实锤痛恨。容器窗轮巡切换的可见症状就是它
- **替代**：`verifyContainerAccount(context, email)`（container-identity.js）——`myaccount?authuser=<email>`
  单导航 + marker 复核：活会话准确路由直达本槽；回落默认槽/登录页 = 无会话。**全程零串门**
- 已清扫：ensureLoggedIn / doFamilyAccept / payments / doProbe / doShellUnlock / doCloudCheck 容器分支
- **保留一处**：容器台账对账（runner.js ~1332，挂载子号名单匹配）——本质就是枚举全会话，
  操作者手动触发不进批量链
- 未做（方向）：把发现的 authuser 槽位持久化进账号记录，后续单槽直连免复核

## 层级铁律 v2（2026-12-03）：单一导入入口 + 未纳管成员区

- **导入只有一个按钮**（顶栏「导入账号」），按钻取上下文变形：外层=导入母号（mastersOnly），
  母号子页=导入子号（角色+归属双锁定，按钮文案变为「导入子号」）。母号信息卡不再单设导入按钮
  ——两个入口并存是错层导入事故的温床（实证：zombocoe/christekus474 误成母号）
- **母号降级为子号是运维事故修正，不走 adopt**（adopt 有 target_is_master 防御）：
  停服改库 role/parentId/parentEmail，前提是该号名下无子号、无 childrenProfileId
- **母号子页「未纳管家庭成员」区**（renderUnmanaged）：inspect.memberRefs 减去已纳管子号
  减去 familyKicks 台账（侦察滞后于踢出，台账是对账真相源）。行内 补充纳管/踢出 直出，
  masterId 取 state.masterView 而非 drawerState
- **normEmail（前端）与 src/util/gmail.js（后端）同规**：gmail 域去点去加号 googlemail≡gmail，
  两边必须同步改——成员↔子号对账的关联键

## 容器全员签出的营销页陷阱（2026-12-03 实证）

- **myaccount 在零会话浏览器里不重定向到登录页，而是营销页 `www.google.com/account/about/`**——
  container-identity 曾判 `no_identity`，doLogin 分支只有 `signed_out` 才触发补登，
  于是全员签出的容器里子号登录陷入"不登录所以签出、签出所以不登录"死锁（zombocoe 实证）。
  修复：营销页落地 = signed_out 的另一张脸，必须判在 no_identity 兜底之前
- **Roxy 环境"关闭重建"可能丢全部 cookie**：login 需要无扩展环境触发的重建后，
  容器 auth cookie 物理蒸发（0 个 SID 族），所有多签会话归零需重登。
  重建不是免费操作——尽量用对的开窗参数一次开对，避免带扩展/无扩展来回重建
- 测试契约滞后教训：根路径=0 号槽语义（multi-signin 实证）修复后，
  "query hint 不信任"用例仍期望 null。已改为错误 hint=5+根路径→期望 0
  （既认根语义又证 hint 不被读取）

## SMS 接码超时换号（2026-12-03 实证三连坑）

- **单号等码上限默认 90s**（原 600s）：收不到码的号不值得等——英国号 0.062$ 重租比干等划算。
  超时 → cancelRespectingWindow 退款（2 分钟窗口内登记延时退，持久化跨重启）→ 换号重走。设置页粒度改秒
- **三连坑实证（christekus474 解锁失败复盘）**：
  ① 方式选择页的选项文案就是 "Verify your phone number"——phonePage 文本针在方法页上必误中，
     detectSmsStep 把方法页误判 phone 步。修复：方式项可见性判定必须排在 phone 文本针之前
  ② 换号重试不在轮次开头重选短信方式——退回方法页后往不存在的输入框填空。
     修复：chooseSmsMethod 从循环外挪进每个轮次开头
  ③ backToPhoneStep 不识 method 态，乱用 page.goBack()——单页挑战流里直接把页面导航没。
     修复：method 算退回成功（选方式归轮次开头管），goBack 仅 otherWay 点不动时的最后手段
- 回归：`node scripts/sms-verify-retry-e2e.js` 6/6——一轮超时退款 + 二轮重选通关全链

## smsbower 价格档位（2026-12-03 实证）

- 同国同服务有**多档供应商价**（UK/go 实测 0.062/0.064/0.067 并存）——便宜档是低质供应商，
  收不到 Google 短信是常态；平台默认先出便宜库存
- **`minPrice` 是排低质档的开关**（文档原义"愿意支付的最低价"）：config.sms.minPrice=0.065
  排除 0.062/0.064 命中 0.067 优质档。实证：带 minPrice 租号扣款精确 = 0.067
- 设置页已暴露 minPrice 输入；**maxPrice 必须封顶到档位**（2026-12-04 修正）：当初"不设顶=断货报错"
  的假设是错的——不设顶时 0.067 档断货平台会向上升级更贵档位扣款（用户实证价格漂移）。
  正确做法是上下界夹死 minPrice=0.065/maxPrice=0.067 → 只命中 0.067 档，
  断货则 NO_NUMBERS 报错换号重试，这才是"报错而非降级"的本意

## v3 登录 SPA 的隐藏 captcha 元素陷阱（2026-12-03 mohlkescharmann 实证）

- **Google v3 登录是单页应用：captcha 输入（input#ca）、<audio>、密码框全部预渲染在同一 DOM**，
  靠祖先 display:none 显隐切换。密码页的 DOM 里 captcha 元素物理存在但零渲染框
- captchaDomHints 曾用纯存在性探测（querySelector 无可见性检查）→ **任何账号登录必误判 captcha 判死**
- 修复：可见性门禁——渲染框（getClientRects）+ 祖先链 display/visibility 双重检查，
  且必须 querySelectorAll 遍历（first-match 可能是隐藏的那个）。测试契约有门禁条款，删了即红
- 同一陷阱的第二战场（第一战场是短信页双 tel 输入）——**凡 Google 挑战页探测，存在性不等于在场**
- 平反流程：screen.state 改回 unknown + status=pending，重跑登录自证（28s 全自动通关实证）

## 公网暴露：mhcloud 反代 + SSH 反隧道（2026-12-11）

- **链路**：公网 → mhcloud nginx `0.0.0.0:8979` → `127.0.0.1:18787`（sshd -R 监听）
  → SSH 反隧道 → youngj `127.0.0.1:8787`（foogle）
- **入口**：`http://104.233.205.1:8979/qrs`（扫码台；2026-12-14 起也要登录，渠道角色账号）
- **隧道**：youngj 上 `~/foogle/scripts/tunnel.sh` 保活循环（ssh -N -R 127.0.0.1:18787:127.0.0.1:8787 mhcloud），
  `@reboot` cron 拉起，日志 `/tmp/foogle-tunnel.log`。youngj 无 sudo 是选 SSH 隧道而非 WireGuard 的原因
- **鉴权**：`server.js` AUTH_PUBLIC 白名单（/login + /api/auth/login|logout|me + /api/health）
  之外一律要求会话 Cookie（2026-12-14 已由 HTTP Basic 改为系统账号体系，见「系统账号体系」节）；
  旧 `config.auth.password` Basic 口令已废弃，`config.auth` 现只放首启超管凭据。
- **mhcloud 坑**：`pojun` 进程独占回环 8787/8788，通配 bind 会 EADDRINUSE——公网入口只能用别的端口（8979）；
  该机 ufw active，开端口要 `ufw allow`（root 可做）
- **youngj ufw**：8787 对 LAN 仍需用户 `sudo ufw allow 8787/tcp`（隧道走回环不受影响）

## 母号拉子号 = 勾选弹窗（2026-12-11 用户裁决）

- 母号侧拉子号不再走 txt 导入：`modal-pullchild` 弹窗列出全部非母号，勾选 →
  未归属先 `batch-edit` 关联本母号 → 整批 `family`（邀请→自动接受加入）
- 入口：母号抽屉家庭组区「拉子号」、钻取子页页头「拉子号」按钮（原"导入子号"，且修复了
  钻取态文案叫导入子号却开母号导入的 bug）；`data-import-child`/`openImportForChild` 已删
- 不可拉项置灰并标因：死号 / 已归属其它母号 / 已加入本家庭；默认预勾选"已归属未入家"的子号
- txt 导入子号仍在子号页（importCtx='child'），系统外的新号先进池再从母号侧勾选拉

## 系统账号体系（2026-12-14 用户裁决，取代扫码身份/渠道 key）

**全站登录**：除登录页/静态资源/`/api/auth/login|logout|me`/`/api/health` 外都要会话 Cookie
（`foogle_sid`，httpOnly、7 天、SameSite=Lax）。HTML 未登录 302 `/login`，API 返 401
`{needLogin:true}`。口令 `scrypt$<salt>$<hash>`（`src/auth.js`），会话存 `db.sessions`。

- **角色**：`super` 超管（全部）/ `admin` 管理员（不能增删账号、不能改角色；**可**创建渠道账号、
  可改任意密码）/ `channel` 渠道（只扫码 + 导入，页面只放行 `/qrs`、`/qr/:id` 与其 API）。
  能力矩阵 `src/auth.js#can()`——新增动作只加这里一张表
- **账号**：id = 16 位大小写字母数字（`makeUserId`），登录名 = 邮箱（小写归一），无注册入口，
  账号只由后台创建。首个超管启动自举（`ensureBootstrapAdmin`，空库时建一次）：
  凭据优先级 **`FOOGLE_ADMIN_EMAIL`/`FOOGLE_ADMIN_PASSWORD` 环境变量 >
  `config.auth.adminEmail`/`adminPassword`（config/settings.json，已 gitignore，明文口令不进仓库）
  > 默认 `admin@foogle.local` / 随机 24 位**。逐字段独立回退（只配邮箱也能配随机密码）；
  随机密码只打日志一次，配置给的密码不打日志；显式凭据不合法（邮箱/密码<8 位）启动即抛错。
  `GET/PATCH /api/config` 里 `auth.adminPassword` 一律脱敏成 `********`（未配置=空串）；
  PATCH `auth` 仅超管可改。**首启一次后改配置不重置任何账号密码**（改密走面板/接口）
- **配置密钥统一脱敏（2026-12-14 用户裁决）**：`GET /api/config` 曾浅拷贝整个 config，
  roxy/adspower 的 `apiKey`、`sms.apiKey`、`push.targets.*.token`、`auth.adminPassword`
  全部明文下发到浏览器。现统一收口 `src/config-secrets.js`：
  `maskConfig`（出站全改 `********`，未配=空串）· `stripMaskedSecrets`（PATCH 里掩码=没改，
  剥掉后 deepMerge 保留库存值；清空输入框=空串=真删）· `unmaskField`（探测接口表单留空/掩码
  = 用已存值）。**新增密钥字段必须同时登记在 `maskConfig` 的路径清单里**，
  `scripts/test-config-secrets.js` 按 `token|apiKey|adminPassword` 正则自动核对全覆盖，漏了即红。
- **密码只在创建/重置时出现一次（2026-12-14 用户裁决）**：**不支持查看密码**——库里只留
  `passwordHash`（scrypt），`userOut` 不下发任何明文，`GET /api/users` 也没有密码列。
  新密码只在 `POST /api/users` / 改密响应里回传一次。**创建账号在表单里生成密码**
  （前端 `genPassword`，可手改），密码框旁有随机/复制按钮，创建后**不再弹窗展示密码**；
  忘了只能重置
- **扫码台导入入口已关（2026-12-14 用户裁决）**：`server.js` 常量 `QR_IMPORT_ENABLED=false`，
  `/qrs` 的「＋ 导入账号」按钮/粘贴框/脚本整段不渲染；接口 `/api/accounts/import` 保留，改回 true 重启即恢复
- **数据**：`db.users` / `db.sessions` 懒初始化（不进 migrateDb，保 dryRun 不写库契约）；
  账号归属 `acc.channelUserId`（旧 `acc.channelId` 读兼容）。删渠道账号 → 名下 Google 号解绑回公共池
- **测试夹具**：起 server 的脚本必须带 `users` + `sessions` 与 Cookie 头，
  否则一律 401（见 test-job-dedup / test-container-panel）

## 渠道视图：/qrs?cid=（2026-12-14 用户裁决）

用户原话：「点击渠道 ID 时，现在是统计所有渠道的数据，应该是显示这个渠道的数据，通常需要通过
url 带 cid=xxx 来过滤。」——**「渠道账号登录之后看到的页面」就是 `/qrs`**，所以 cid 的作用
不是新做一个页面，而是让管理员看到**与该渠道本人登录完全一致**的那一份数据。

- 渠道页的渠道 ID 链接 = `/qrs?cid=<渠道账号id>`（`channelLink()`）。
- `/api/qr-queue?cid=` 与 `/qrs?cid=` 走同一个解析器 **`viewAsChannel(req, url)`**：
  - 渠道角色 → 恒为自己（URL 里写别人的 cid 也无效，防越权）
  - 超管/管理员 + 合法 cid → 以该渠道身份取数（作用域/计数/徽章全按该渠道）
  - 超管/管理员无 cid → 全量；cid 无效 → 退回全量并标 `cidInvalid` 供页面提示
- **不变量：cid 视图的 items/candidates/sessions/stats 必须与渠道本人登录逐项相等**
  （`scripts/test-qr-queue-roles.js` 直接对拍两次调用）。所以新加任何作用域规则，
  一律写在 `channelUserCanSeeAccount` / `channelUserSessionVisible` 里，别在 cid 分支另写一套。
- 写动作（认领/释放/确认/解锁）走 **`actingUser(req, url)`**：cid 视图下算该渠道记的账
  （`session.owner` / `qrStats` / `qrDaily` 都记到渠道头上），与渠道本人操作一致。
- 页面：`/qrs` 把 cid 内联成 `CID` 常量，**所有 fetch 经 `withCid()` 自动带 `?cid=`**；
  徽章显示该渠道邮箱；scope 条在管理员代看时显示「渠道视图：xxx」+「看全部渠道 →」，
  渠道本人则是「本渠道视图」（没有回全量的入口）。`/qr/:id` 单码页同样支持 cid 透传。
- 渠道页本身**不展示名下账号**（2026-12-14 用户裁决：渠道名下不需要账号），只保留
  邮箱/ID/名下账号数/扫码数/创建时间 + 扫码日报。

## 导入人记账（2026-12-14 用户裁决）

同一句话的后半：「子账户、母账号导入的数据，和管理员账号关联记账」——指菜单「母号」「子号」
的导入操作：**谁（哪个管理员/渠道）导入的号就记到谁名下**，与渠道归属是两件事。

- `acc.importedBy` = 执行导入的登录账号 id（`acc.importedAt` 同时记）
- 挂在 `importAccounts(text, defaults, { importedBy })` 的 opts 上——**母号导入、子号导入、
  补充子号资料三条路径都传 `req.user.id`**；dryRun 不传（只算不写）
- **只记首次**：重导 / 补资料不覆盖已有 importedBy
- 空 = 系统自动建档（容器同步自动拉子号 `runner.js` 不传）——UI 显示「系统」
- 账号页新增「导入人」列（仅 `caps.usersRead` 的角色可见）+ 工具栏导入人下拉
  （`#imported-filter`，含「系统自动建档」= `none`），抽屉账号信息区也显示

**筛选契约（`listAccounts`）**：`filter.importedBy`（登录账号 id | `'none'`），
走 `GET /api/accounts?importedBy=`。

**树形视图的严格匹配坑**：`tree=1` 的历史契约是「母号命中 → 展开整组」，但导入人筛选是
「只看这些号」的语义——`strictMatch`（有 importedBy 时）关掉整组展开，只保留命中的子号
（母号仍会被返回作为父节点承载子号，不能丢，否则子号页没有父）。**前端 `accMatchesScope`
在渲染层再挡一次**，否则母号页会冒出不是该导入人的母号。

回归：`scripts/test-channels.js` 33/33（导入人记账、dryRun、不覆盖、导入人筛选）·
`scripts/test-qr-queue-roles.js`（含 cid 视图与渠道本人对拍）。
