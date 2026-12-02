# 母子账号模型（1 母 : N 子）

这份文档定义**账号之间的归属关系**：谁是母号、谁挂在谁下面、容量怎么算、状态怎么流转、删了母号子号怎么办。

一句话：**母号 = Google 家庭组管理员 的本地投影，子号 = 家庭成员 的本地投影；模型只做记账与编排，Google 侧的硬规则一条都不绕。**

> **核对基线**：`src/store.js`（2026-12-01 21:23，`DB_VERSION = 2`）、`src/server.js`（21:05）、`src/runner.js`（21:03）、`src/google/family.js`、`src/config.js`。
> 按**函数名 + 行为**引用（此刻 `src/` 正在被并行改写，行号会漂）。
> 标记：**✅ 已实现**（能指到写入点）。仍未闭环的地方直接写「未实现」并注明卡在哪一步，不另设符号。

---

## 0. 现状快照（谁在哪一层）

| 层 | 文件 | 已有 | 缺口 |
|---|---|---|---|
| 存储 / 模型 | `src/store.js` | `DB_VERSION=2`、`ROLES`、`INVITE_STATES`、`defaultCapacity()`、`applyAccountDefaults()`、`migrateDb()`、`makeAccount()` 落六个字段 | —（`inviteState` 建号初值取 `makeAccount()` 的 `seed.inviteState`，之后由链路回写，见 §2.1） |
| 解析 / 建树 | `src/store.js` | `parseImportText()` 认段头/缩进/`role=`/`parent=`、查环、查 `parent_is_child`；`importAccounts()` 建树、补建母号、冲突/容量判定、`dryRun` | — |
| 视图 / 规则 | `src/server.js` | `roleOf()`（老数据兜底）、`capOf()`、`slotsFor()`、`groupKeyOf()`、`childrenOf()`、`ancestorIds()`、`?tree=1`、`children/adopt/release` | —（面板已消费 `?tree=1`：`public/app.js · loadAccounts()` 固定带 `tree=1`，默认视图就是 `tree`） |
| 编排 | `src/runner.js` | `ACTIONS` 11 个（含 `familyaccept` → `doFamilyAccept()`）；`doChain()` 先 `planChain()` 再按 `mode` 分流到 `doChainMaster()` / `doChainChild()` / solo；并发闸门；同账号互斥 | 子号参与执行已落地，链路回写 `inviteState`（详见 §5） |
| 删除 | `src/store.js` | `removeAccounts()` **级联**：删母号时子号降级 `standalone` + 写 history | — |

结论：**模型、导入建树、规则强制、删除级联、子号参与执行都已经在代码里**——母号链路按 `planChain()` 的计划邀请、把 `familyaccept` 入队，子号链路接受邀请并回写 `inviteState`（见 §5）。

---

## 1. 为什么是 1 母 : 5 子

| 事实 | 值 | 来源 |
|---|---|---|
| Google 家庭组成员上限 | **6 名**（1 名管理员 + 最多 5 名成员） | Google 家庭群组的产品限制，不是本工具的设定 |
| 容量默认值 | `config.family.perAccountInviteLimit`（缺省 **5**） | `store.js · defaultCapacity()` |
| 视图兜底 | `DEFAULT_CAPACITY = 5` | `server.js`（记录里 `capacity` 非法时用） |
| 单批邀请条数 | 同一个 `config.family.perAccountInviteLimit` | `family.js · inviteFamilyBatch()` 的 `.slice(0, limit)` |

所以「1 母 : 5 子」是**天花板对齐**：一个母号最多把 5 个子号拉进同一个家庭，第 6 个在 Google 侧就会撞上「家庭人数已达上限」（`family.js` 的 `LIMIT` 词表 → `state='limit'`）。

### 1.1 同一份配置，两个用途（别混）

`perAccountInviteLimit` 同时被两处读，语义不同：

| 读取点 | 时机 | 语义 |
|---|---|---|
| `defaultCapacity()` | **建账号时快照**进 `account.capacity` | 这个母号**能挂几个子号**（持久化，之后改配置不影响老账号） |
| `inviteFamilyBatch()` | **每次执行时**现读 | 这一**批**最多发几条邀请（实时生效） |

由此得到三条推论：

1. **改设置里的 `perAccountInviteLimit` 不会改老账号的容量**——它只影响之后新建账号的 `capacity` 初值。要改某个母号的容量，得写它的 `capacity` 字段；目前唯一写入点是 `adopt` 成功时的 `patchAccount(master.id, { role:'master', capacity: capOf(master) })`（只回填，不改值）。
2. **容量超额在两处、两种强度**：
   - 导入期：软告警 `over_capacity`（`importAccounts` 的 `warnings[]`，`line: 0`，只在 `used > capacity` 时记一条），导入照收，同时在 `groups[].overCapacity` 标 `true`；
   - 过继期：`POST /api/accounts/:id/adopt` 是**硬 409**（`母号容量不足：已用 x/y，本次需再挂 z`），一个都不挂。
   这个不对称是刻意的：导入允许「先堆着，回头拆组」，`adopt` 不允许撑破模型。
3. `server.js` 的 `capOf()` **不读 config**，只用记录上的 `capacity`，缺省落常量 5。所以「视图显示 5」不代表配置是 5；要看配置就读 `/api/config`。

---

## 2. 数据模型

### 2.1 字段表

六个字段挂在**账号记录本身**（`data/db.json` → `accounts[id]`），不是关联表。理由：账号是唯一实体，关系是它的属性，树查询时现算——`parentId` 单值天然保证「一个子号只有一个母号」。

| 字段 | 类型 | 取值 | 谁写 | 谁读 | 缺省 |
|---|---|---|---|---|---|
| `role` | string | `master` \| `child` \| `standalone` | `importAccounts` / `adopt` / `release` / `removeAccounts` / `migrateDb` | `roleOf()`、`filterByRole()`、`/api/batch {role}`、`stats()` | `'standalone'` |
| `parentId` | string | 母号的 `id`（`idForEmail` 的 12 位 hex）或 `''` | 同上 | `roleOf()`、`childrenOf()`、`slotsFor()`、树构建 | `''` |
| `parentEmail` | string | 母号邮箱（小写） | 同上 | `accountView()`、`listAccounts({q})` 搜索 | `''` |
| `capacity` | number | ≥1 整数（**总是有值**） | `makeAccount()` 取 `defaultCapacity()`；`adopt` 回填 | `capOf()` → `slotsFor()` → `adopt` 校验 | `defaultCapacity()`（=5） |
| `inviteState` | string | `none` \| `pending` \| `sent` \| `joined` \| `rejected` \| `conflict` | 建号/导入：`makeAccount()` 取 `seed.inviteState`（`INVITE_STATES` 校验，非法落 `none`）；链路：`doChainMaster()` 逐个成功子号写 `sent`，`doFamilyAccept()` 按 `acceptFamilyInvite()` 的返回写 `joined` / `rejected` | `accountView()` | `'none'` |
| `groupKey` | string | 母号 `m:<母号id>`；子号继承母号的；其他 `''` | `adopt` / `release`；否则视图现算 | 分组视图、批量选择 | `''` → `groupKeyOf()` 现算 |

`idForEmail(email) = sha256(email 小写).slice(0,12)`——**同一个邮箱在任何机器上算出同一个 id**，导出/导入/对账不需要 id 映射表。

### 2.2 派生规则（视图层，不落库）

```js
// server.js
roleOf(acc, all):
  acc.parentId 且 role !== 'master'        → 'child'
  role === 'master'                        → 'master'
  有别的账号 parentId === acc.id            → 'master'   // 老数据没写 role 也能认出来
  role ∈ {master, child, standalone}       → role
  其它                                      → 'standalone'

groupKeyOf(acc, role):
  acc.groupKey 非空 → 原样
  role === 'master' → `m:${acc.id}`
  role === 'child'  → `m:${acc.parentId}`
  其它              → ''

slotsFor(master, all):
  { used: childrenOf(all, master.id).length,
    capacity: capOf(master),
    free: max(0, capacity - used),
    overCapacity: used > capacity }
```

### 2.3 示例 JSON

`GET /api/accounts?tree=1` 的一棵子树（`accountView` 的真实形状；`secrets=1` 才有 `password/totp/recovery`）：

```json
{
  "ok": true,
  "tree": [
    {
      "id": "9f2c1a4b7e05",
      "email": "master.b@gmail.com",
      "status": "logged_in",
      "statusLabel": "已登录",
      "statusDetail": "支付资料: 支付资料已关闭",
      "role": "master",
      "parentId": "",
      "parentEmail": "",
      "capacity": 5,
      "inviteState": "none",
      "groupKey": "m:9f2c1a4b7e05",
      "stats": { "loginOk": 1, "loginFail": 0, "familySent": 2, "paymentsClosed": 1 },
      "slots": { "used": 2, "capacity": 5, "free": 3, "overCapacity": false },
      "children": [
        {
          "id": "3a77c0d18b4e",
          "email": "child.b1@gmail.com",
          "role": "child",
          "parentId": "9f2c1a4b7e05",
          "parentEmail": "master.b@gmail.com",
          "capacity": 5,
          "inviteState": "none",
          "groupKey": "m:9f2c1a4b7e05"
        }
      ]
    }
  ],
  "standalone": [],
  "stats": { "total": 3, "masters": 1, "children": 1, "standalone": 1, "overCapacity": 0 },
  "runtime": { "queued": 0, "active": 0, "done": 1, "failed": 0 }
}
```

`children[]` 里**没有** `slots`（只有母号有）；`capacity` 每个视图都带（`capOf()` 无条件返回），但不代表子号有容量语义。

---

## 3. 状态机

### 3.1 先分清三样东西

| 载体 | 表示 | 谁写 |
|---|---|---|
| `status` | **单值枚举**，账号当前所处位置 | `setStatus` / `patchAccount`（runner 各动作） |
| `stats.*` | **累计计数**，只加不减 | `bumpStat` |
| `statusDetail` | 自由文本，最近一次动作的说明 | 各动作 |

`status` 的 13 个合法值（`store.js · STATUS`，括号内是面板中文）：`pending`(待处理) `launching`(启动中) `running`(执行中) `logged_in`(已登录) `otp_required`(需二次验证码) `needs_verification`(需人工验证) `captcha`(人机验证) `bad_password`(密码错误) `blocked`(被风控拦截) `suspended`(账号被停用) `logged_out`(未登录) `closed`(已关闭) `error`(出错)。

⚠️ **没有 `payments_closed` 这个 status。** 关完支付资料后账号仍是 `logged_in`，只是 `statusDetail` 变成 `支付资料: …`、`stats.paymentsClosed +1`。用 `status` 判断「支付资料是否已关」是错的，要看 `stats.paymentsClosed > 0`。

### 3.2 母号：`chain` 一条链上真实发生的事

```
        submit(chain)
              |
              v
   ┌──── pending ────┐          (导入后的初始态)
   │                 │
   │ ensureSession   │          runner.doLogin
   v                 v
 launching ──────> running ──(login 成功)──> logged_in ──(bumpStat loginOk)
   │                 │                          │
   │                 │ (login 失败)              │ doFamily
   │                 v                          v
   │   blocked / captcha / needs_verification / otp_required /
   │   bad_password / suspended / error     邀请 sent×N
   │   ← STATUS_FROM_LOGIN 的映射                   │
   │                                    bumpStat familySent += N
   │                                    statusDetail = "邀请 N/M 成功"
   │                                               │  (第 1 步失败则整链中断)
   │                                               v
   │                                          doPayments
   │                                               │
   │                              r.ok && countsAsClosed(state)   ← 只有 state='closed'
   │                                               │
   │                                    bumpStat paymentsClosed += 1
   │                                    （already_closed / no_profile 只写 history，不计数）
   │                                    status 仍 = logged_in
   │                                               │
   └────────────────── closeSession ←──────────────┘
```

要点：

- `logged_in` 是**终点态**；链路跑完不会回 `pending`（只有 `doClose` 在 `running/launching` 时才回落 `pending`）。
- **第 1 步失败即整链中断**：`doChain` 里 `if (!loginRes.ok) return`，`family`/`payments` 一步都不跑。
- 是否留窗口由 `keepOnError()` 决定：`config.keepBrowserOpenOnError && !config.headless`。

### 3.3 子号：`inviteState` 六态（由 `doChainMaster()` / `doChainChild()` 落地）

```
 创建/导入        母号发出邀请            Google 侧结果
   (无) ──> pending ──────> sent ──┬──> joined     子号接受并进了家庭
                                  ├──> rejected   Google 明确拒绝/超时
                                  └──> conflict   该号已在别的家庭（硬规则）
              └──────────────> rejected   （母号侧 state='limit'/'error' 时）
```

`inviteState` 与母号 `doFamily` 返回值的对应（`family.js · inviteFamilyMember` 的 `state`；「应为」是目标契约，实际已写入的值见本节末段）：

| 母号侧 `results[].state` | `r.ok` | 子号 `inviteState` 应为 | 备注 |
|---|---|---|---|
| `sent` | true | `sent` | 只代表**邀请发出去了**，不代表 joined |
| `limit` | false | `rejected` | 家庭人数已满（6 人） |
| `conflict` | false | `conflict` | 「已属于其他家庭」 |
| `rejected` | false | `rejected` | Google 拒绝 |
| `captcha` / `need_login` | false | `pending` | 没发成功，可重试（批量遇这两种会**直接 break**） |
| `error` / `unknown` | false | `pending` | 页面没认出来，可重试 |

**这张表三档已落地、两档仍是契约**：

- **母号侧**：`doChainMaster()` 拿 `doFamily` 的 `results` 过滤出 `r.ok` 的子号，逐个 `patchAccount(inviteState:'sent')` 并按子号 `bumpStat(master,'familySent')`——只有 `sent` 这一档写。
- **子号侧**：`doFamilyAccept()` → `acceptFamilyInvite()`：`joined` → `inviteState='joined'` + `status='logged_in'`；`rejected`（`conflict` 也归这里）→ `inviteState='rejected'` + `status='needs_verification'`；`captcha` 只改 `status`；`no_invite` / `unknown` 不动 `inviteState`（详见 §5.4）。
- **`conflict` / `pending` 两个取值仍是契约（未实现）**：全仓库没有把子号写成这两个值的写入点，只有建号/导入能从 `seed.inviteState` 带进来（`store.js · makeAccount()`）。母号侧 `limit`/`conflict`/`error` 目前只落在母号自己的 `statusDetail` 与 `history` 里，子号记录不动——想补齐得在 `doChainMaster()` 里对 `r.ok === false` 的子号也做一次 `patchAccount`。

**例外**：单独跑 `family` 动作（不经 `chain`）时，`doFamily` 仍只做 `bumpStat` + `addHistory`（`detail` 拼 `email:state`），不回写任何子号记录——它只认邮箱列表，不认子号记录。`inviteState` 的读取点是 `accountView()` 与面板的邀请态徽标。

### 3.4 计数关系（全文最容易写错的一节）

| 计数 | 写入点 | 触发条件 | 幂等 |
|---|---|---|---|
| `stats.familySent` | `doFamily` → `bumpStat(id,'familySent',sent)`；链路里由 `doChainMaster()` 按成功子号逐个 +1（`doFamily` 收 `countStat:false`，不重复计） | `sent = results.filter(r => r.ok).length`，即**每发出一条邀请 +1** | ❌ 重跑继续累加 |
| `stats.paymentsClosed` | `doPayments` → `paymentsStatDecision(r).countClosed` → `bumpStat(id,'paymentsClosed')` | `r.ok && countsAsClosed(state)`，即**只有** `state === 'closed'`；`already_closed` / `no_profile` 走 `historyOnly`：只写 history、只把 `status`/`statusDetail` 记成 `logged_in`，不计数 | ⚠️ 只有真的关成功才 +1；`already_closed` 重跑不再灌水（旧虚高已修） |
| `stats.loginOk` / `loginFail` | 各动作登录成功/失败 | 每次登录 | ❌ 累加 |

**「子号 `joined` 之后母号 `familySent` 才 +1」是错的**，与代码相反：

1. `familySent` 在 `doFamily` 里就加了，加的是**发出成功数**（读 Google 页面的「邀请已发送」文本）；链路里这一笔改由 `doChainMaster()` 按「确认发出去的子号」记，口径不变、只是换了记账位置；
2. 「是否 joined」在 page 上读不到确定答案——`readFamilyOverview()` 只数家庭详情页里的邮箱个数得到 `memberCount`，它连「谁是子号」都不认，只是个数字；
3. 所以 `familySent=5` 的准确含义是「这个母号发过 5 次成功邀请」。要核对真实成员，看 `readFamilyOverview().memberCount`（母号自己在里面，6 人家庭 = 5 个子号 + 1）。

`stats.paymentsClosed` 的旧缺陷（把 `already_closed` 也算成功、重跑虚高）**已修复**：判据收敛到纯函数 `chain-plan.js · paymentsStatDecision()` + `countsAsClosed()`，`doPayments` 只在 `decision.countClosed` 为真时 +1，`already_closed` / `no_profile` 只走 `historyOnly`。`closed` 每次命中仍 +1——那一次确实执行到了关闭态，不再是「没关也涨数」的虚高。

---

## 4. 约束与边界

| # | 约束 | 强制点 | 违反时的行为 |
|---|---|---|---|
| 1 | 子号只能有一个母号 | `parentId` 是单值字符串 | 结构上不可能挂两个；改写即覆盖 |
| 2 | 母号不能当子号 | `adopt`：master 自己 `roleOf==='child' \|\| parentId` → 409 | 409 `该账号本身挂在别的母号下` |
| 3 | 被挂对象不能是母号 | `adopt`：`roleOf(child)==='master' \|\| childrenOf(child).length` → `target_is_master` | 409 + `conflicts[]` 明细 |
| 4 | 不许成环 | `adopt` 用 `ancestorIds()` 上溯；解析层有 `findCycles()` | 409 `cycle`（导入期则是 `errors[].cycle`，该行被剔除） |
| 5 | 不许自己挂自己 | `childIds.includes(master.id)` | 400 `不能把母号挂到自己下面` |
| 6 | 不许抢别人的子号 | `child.parentId && !== master.id` → `already_has_parent`；库里已有 `already_child` | 409，整批不动 |
| 7 | 容量上限 | `used + incoming > capacity` | `adopt` 409；导入期只记 `warnings[].over_capacity` |
| 8 | 冲突时全部回滚 | `if (conflicts.length) return 409` **在写任何记录之前** | 原子：要么全挂上，要么一个不挂 |
| 9 | 删母号 → 子号降级 | `removeAccounts()` 检测「是母号或有人以它为父」→ 逐个子号写 `parentId:'' / parentEmail:'' / role:'standalone'`，并追加 history `parent_removed` | ✅ 已实现，不再留悬空引用 |
| 10 | 一个 Google 账号不能同时在两个家庭 | Google 侧硬规则，工具**不绕** | 母号邀请时页面命中 `CONFLICT` 词表 → `state='conflict'`；只能换号或先从原家庭退出 |

关于第 10 条，`CONFLICT` 词表实测覆盖：`已属于其他家庭` / `已经属于某个家庭` / `其他家庭群组` / `already in a family` / `another family`（`family.js`）。页面改文案就会漏判成 `unknown`，这是脆点。

---

## 5. 执行顺序：一个母号带 N 个子号跑「一键链路」

「跑不跑、邀请谁、谁入队」和「开浏览器、点页面」被拆成了两层：

| 层 | 文件 | 职责 | 副作用 |
|---|---|---|---|
| 判定层（纯函数） | `src/chain-plan.js` | `planChain()` / `applyPlanQueue()` / `countsAsClosed()` / `paymentsStatDecision()` / `normalizeCapacity()` | 无：不 import 浏览器、不写库 |
| 编排层 | `src/runner.js` | `ACTIONS`、`doChain()` 三分流、入队、状态与计数回写 | 有：开 profile、写 `status` / `inviteState` / `stats` |

判定层刻意不依赖 `browser.js` / `playwright` / `store.js`，所以 `scripts/test-chain-plan.js`（`node scripts/test-chain-plan.js`，21 条断言全 PASS）覆盖的就是 runner 线上调用的同一份函数，不是另抄一遍的假实现。

### 5.1 `planChain()`：一次调用算出整条链路

签名：`planChain(account, children, { capacity })` → `{ mode, invitees, truncated, overflowChildren, enqueue, warnings }`。

| 字段 | 含义 | 判定规则 |
|---|---|---|
| `mode` | `master` \| `child` \| `solo` | `role==='master'`，或 `role!=='child'` 且名下有子号（隐式母号）→ `master`；`role==='child'` 且有 `parentId` → `child`；其余 → `solo`（保持改造前行为） |
| `invitees` | 本次要邀请的邮箱 | 只认 `parentId === account.id` 的子号；邮箱小写去重、跳过没邮箱的、跳过自己；再 `slice(0, cap)` |
| `truncated` / `overflowChildren` | 超容量没排上的子号数与邮箱 | `candidates.slice(cap)`，**带出来而不是静默丢**，同时给 `over_capacity` 警告 |
| `enqueue` | 要排进队列的子号任务 | `{ accountId, action:'familyaccept' }`，顺序 = `invitees` 顺序（先邀请成功的先接受） |
| `warnings` | 不致命的问题 | `over_capacity` / `child_no_email` / `child_no_parent`，形状 `{code, message}` |

容量经 `normalizeCapacity(value)` 归一：**0 / 负数 / 非数字一律回落 5**（`chain-plan.js · DEFAULT_CAPACITY`）。`capacity: 0` 的老数据不会退化成「一个子号都不邀请」，而是按默认 5 跑。

### 5.2 `ACTIONS` 与 `doChain` 的三分流

`ACTIONS` 现在 11 个（`runner.js · ACTIONS`）：`launch` `close` `verify` `login` `qrdowngrade` `family` `familyaccept` `payments` `probe` `warmup` `chain`。

`familyaccept` 是「子号接受家庭邀请」，`handle()` 里分派到 `doFamilyAccept()`——「没有接受邀请的动作、子号只能人工点」已经不成立。

`doChain()` 第一件事不是开浏览器，而是先算计划再按 `mode` 分流（简化示意，实际有 `try/await`、`steps` 记录与 `closeSession`）：

```js
children = listAccounts({ parentId: account.id });
plan     = planChain(account, children, { capacity: account.capacity });   // step:'plan'
if (!(await this.doLogin(account)).ok) return { ok:false, detail:'链路在第 1 步中断' };
if (plan.mode === 'master') return this.doChainMaster(account, job, plan, children, steps);
if (plan.mode === 'child')  return this.doChainChild(account, job, steps);
// solo：login → family(job.params.invitees 或 config.family.invitees) → payments，与改造前完全一致
```

`plan.truncated > 0` 时先 `logger.warn` 一行（不阻塞链路），母号链路结束时再补一条 `step:'family-overflow'`（`ok:false`）。

### 5.3 母号链路：出去的是「邀请 + 队列条目」，不是 N 个浏览器

```
submit({ action:'chain' })  on master
          |
          v
  planChain(master, children)          ← step:'plan'，纯函数，秒出
          |   mode=master
          |   invitees=[c1..cN]        （slots 内的）
          |   enqueue =[familyaccept × N]
          v
  doChainMaster
          |
   login(master)                       ← 失败即整链中断，family/payments 一步都不跑
          |
          v
   family：只邀请 plan.invitees（countStat:false，计数不在这里加）
          |  每个 r.ok 的子号：patchAccount(inviteState='sent')
          |                   bumpStat(master,'familySent')   ← 邀请发出就 +1
          |  实际发出 < 计划 时 warn 一行（被 limit/conflict/captcha 挡下的那些）
          v
   payments(master)                    ← 只有 state==='closed' 才 +1（见 5.4）
          |
          v
   applyPlanQueue(只留「真发出去」的子号)  ← submit({action:'familyaccept', params:{masterId}})
          |
          +--> queue: [child1 familyaccept] [child2 familyaccept] ...
                        |  子号各自排队，由 pump() 按 maxConcurrentInstances 限流
                        v
                  child 各自 openProfile → login → familyaccept → payments
```

三条要点：

1. **子号不在母号 job 里开浏览器**。母号链路只往队列塞 `familyaccept` 任务（`submit()` 立刻 `pump()`），真正开 profile 的是队列调度。1 母 + 5 子不会在一个 job 内堆 6 个 Chrome，也不会因为某个子号卡住拖死母号。
2. **只给「邀请确实发出去」的子号排队**（`sentChildren` 与 `plan.enqueue` 取交集），避免白开一次浏览器去接一条根本没发的邀请。
3. **入队可关**：`config.family.autoAcceptOnChildChain === false` 时母号链路不入队（`step:'enqueue-children'` 为空），母号只发邀请。

超容量的子号本次既不进 `invitees` 也不入队，但会出现在返回值的 `overflowChildren` 与 `warnings` 里，日志也有一行——**不静默丢**。

### 5.4 子号链路：接受邀请、状态回写、计数口径、开关

**顺序**：`login → familyaccept → payments`（`doChainChild()`）。

- `masterId` 取 `job.params.masterId`，缺省退化用 `account.parentId`（`doFamilyAccept()` 开头）。母号入队时已经把 `masterId` 带上。
- `config.family.autoAcceptOnChildChain === false` 时该步直接 `skipped`（不打页面），`step:'familyaccept'` 记为 `{ok:false, skipped:true}`。
- `doFamilyAccept()` 先 `probeLogin()` 探会话：未登录或登错号才走 `doLogin()`，避免每条链路重复登录。

**`acceptFamilyInvite()` 的五态与回写**（`google/family.js` 归类，`runner.js` 回写）：

| `state` | 含义 | 回写 |
|---|---|---|
| `joined` | 已在家庭里 / 页面显示已加入 | `inviteState='joined'`，`status='logged_in'` |
| `no_invite` | 没有待处理的邀请 | **不降级** `inviteState`，只把 `status` 写回 `logged_in`（账号本身是好的） |
| `rejected` | 邀请失效/被撤销/已在别的家庭（`conflict` 也归这里） | `inviteState='rejected'`，`status='needs_verification'` |
| `captcha` | 接受时撞人机验证 | `status='captcha'`，`inviteState` 不动 |
| `unknown` | 页面没认出来 / 超时（`acceptTimeoutMs`） | **状态完全不动**，留现场给人看，不误报 `joined` |

**`stats` 口径**（两处最容易写错的地方）：

| 计数 | 触发条件 | 说明 |
|---|---|---|
| `stats.familySent` | **邀请发出成功就 +1**（`results.filter(r=>r.ok)`），不是 `joined` 才 +1 | 母号链路逐个成功子号 `bumpStat(master,'familySent')`，同时给 `doFamily` 传 `countStat:false`，**避免同一次邀请被计两遍** |
| `stats.paymentsClosed` | 只有 `state==='closed'` 才 +1（`countsAsClosed()`） | `already_closed` / `no_profile` 走 `paymentsStatDecision().historyOnly`：只写 history、仍把 `status` 记 `logged_in`，**重跑不再虚高** |

**`config.family` 的三个新开关**：

| 键 | 默认 | 作用 |
|---|---|---|
| `autoInviteChildren` | `true` | 母号链路是否自动邀请 `planChain` 算出来的子号；关掉则回落到 `job.params.invitees` / `config.family.invitees` 手写列表（老行为） |
| `autoAcceptOnChildChain` | `true` | 子号链路是否自动接受邀请；也为 `false` 时母号链路不入队 |
| `acceptTimeoutMs` | `30000` | 子号等待「接受邀请」结果的预算，超时判 `unknown` |

**并发闸门仍然只认实例数**（`runner.pump()`）：

```js
const max = Math.max(1, Number(config.maxConcurrentInstances || 3));   // 默认 3
while (this.active < max) {
  const idx = this.queue.findIndex(j => !this.busy.has(j.accountId));  // 同账号串行
  ...
}
```

1 母 + 5 子 = 6 个 `familyaccept` / `chain` 任务，最坏 **2 轮**跑完；`busy` 保证同一账号不并发，所以「调高并发」不能加速单账号链路，只会抬高「同 IP 段短时间多实例」的暴露面。

### 5.5 真机未验的部分

1. **选择器候选是推的**：`family.js` 的 `NEEDLE`（`joined` / `noInvite` / `rejected` / `captcha` / `conflict`）和接受按钮的候选文案，是按常见页面结构＋中英文双语列的，**没有在真实 Family Link 上逐条跑过**。页面文案一改就会掉到 `unknown`——这是设计内的降级（保留现成现场，不误报）。
2. **母号管理员二次批准（未实现）**：Google Family Link 对部分账号/地区可能要求母号侧再确认一次，当前只做**子号侧接受**。遇到「等待管理员批准」这类页面会判 `unknown`，不会误报 `joined`；要闭环得再加一步母号侧确认，这一步目前代码里没有。
3. **邀请尚未生效就接受**：母号刚发完邀请、子号立刻去接，可能拿到 `no_invite`。这是**幂等**的：`inviteState` 不降级、`status` 仍是 `logged_in`，把链路再跑一遍即可。
4. **子号几乎立刻开跑**：母号 job 入队完就返回，子号 `familyaccept` 可能先于 Google 侧邀请生效，只能拿 `no_invite`（靠第 3 条的幂等兜）。runner 里没有「等 N 秒再接受」的策略，`config.launchStaggerMs` 目前只是设置项，没有参与链路错峰。

---

## 6. 数据迁移 v1 → v2

### 6.1 现状：迁移函数已经存在

`store.js · migrateDb(input)` 是**纯函数**（不碰磁盘），`loadDb()` 读库后自动调用它；有改动就原子写回（`dryRun` 传 `persistMigration:false`，连版本升级都不落盘）。

v1 记录字段（老 `importAccounts` 写的）：`id, email, password, totp, recovery, proxy, label, tags, fpSeed, locale, timezone, proxyInfo, proxyCountry, status, statusDetail, statusAt, lastLoginAt, lastCheckAt, stats{loginOk,loginFail,familySent,paymentsClosed}, history, createdAt, updatedAt`——**一个关系字段都没有**。

v2 补的字段和默认值：

| 字段 | v2 默认 | 语义 |
|---|---|---|
| `role` | 推断：有 `parentId` → `child`，否则 `standalone` | 老数据不会凭空出现母号 |
| `parentId` | `''` | 与 `adopt/release` 写值一致，省掉两套空值判断 |
| `parentEmail` | `''` | 同上 |
| `capacity` | `defaultCapacity()`（=5） | **注意：这里会真的写 5 进记录**，不是留 null |
| `inviteState` | `'none'` | 子号才用 |
| `groupKey` | `''` | 让 `groupKeyOf()` 现算，避免迁移时算错父号 |
| 顶层 `version` | `2` | 迁移完成标记 |

### 6.2 迁移不止补字段，还做三件事

1. **修坏记录**：`accounts[id]` 不是对象的直接删；缺 `id` 补成键名；缺 `email` 补成 `id`。
2. **反向补 `parentEmail`**：`parentId` 有值但 `parentEmail` 空 → 从被指向的账号回填。
3. **解悬空引用**：`parentId` 指向的账号不存在 → 清空 `parentId/parentEmail`，若 `role==='child'` 改回 `standalone`。**这一条替代了老的「删除不级联」缺陷**。

### 6.3 幂等性

- 判定式是 `if (!(k in acc))` 风格（`applyAccountDefaults` 用「值不等于默认才改」），**只补缺失，不覆盖已有绑定**；
- 跑 N 次后 `data/db.json` 内容与跑 1 次相同（除 `version` 已是 2 后不再写盘）；
- 迁移**不动** `updatedAt`、`seq`，所以列表排序不会因为一次升级被打乱。

### 6.4 测试怎么跑（不碰真库）

`store.js` 支持两个环境变量改库位置：

```powershell
$env:GUGUGAGA_DB = "$env:TEMP\ggg-test-db.json"   # 直接指定库文件
$env:DATA_DIR    = "$env:TEMP\ggg-data"          # 或改 data 目录
node -e "import('./src/store.js').then(m=>console.log(m.migrateDb({version:1,accounts:{}})))"
```

现网实测：本文开始时 `data/db.json` 是 `version=1, accounts=0` 的空库；任意一次读库（`loadDb`）都会把它升到 `version=2`——这就是自动迁移，不需要手工跑脚本。用一份 `version:1` 的样本库实测：孤儿 `parentId` 被清空且 `role` 降回 `standalone`、有效父号的 `parentEmail` 被回填、`capacity` 补成 5，第二次再迁 `changed=false`（幂等）。
