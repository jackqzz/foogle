# 前端 innerHTML 安全复核（快照时间：2026-12-01 21:56:43 +08:00）

| 项 | 值 |
|---|---|
| 复核对象 | `public/app.js`（46,080 bytes / 1,248 行，LastWriteTime `2026-12-01 21:51:28`） |
| 旁证文件 | `public/index.html`（221 行）、`src/**`（24 个文件）、`public/style.css`（仅确认无 `content:` 注入面，未深审） |
| 方式 | 只读静态审计 + 数据流追踪 + 机器化插值提取；未起服务、未开浏览器、未执行任何注入 PoC |
| 改动 | 除本文件外未写任何文件；未 commit |

**行号漂移说明**：任务清单给的行号（213 / 242 / 458 / 462 / 489 / 528 / 676 / 823 / 826 / 827 / 880 / 1115）属于更早版本。当前文件已被并行会话改动（新增 `familyStateHint`、`accountCell`、`previewNode` 等块），12 处非空 `innerHTML` 实际落在 **250 / 279 / 527 / 531 / 558 / 597 / 783 / 930 / 933 / 934 / 987 / 1229**。下文一律写成「现行行（旧行）」。

| 旧行 | 现行 | 位移 |
|---|---|---|
| 213 | 250 | +37 |
| 242 | 279 | +37 |
| 458 | 527 | +69 |
| 462 | 531 | +69 |
| 489 | 558 | +69 |
| 528 | 597 | +69 |
| 676 | 783 | +107 |
| 823 | 930 | +107 |
| 826 | 933 | +107 |
| 827 | 934 | +107 |
| 880 | 987 | +107 |
| 1115 | 1229 | +114 |

---

## 结论摘要（12 处各一行判定 + 总计）

| # | 现行行（旧行） | 载体 | 判定 | 一句话依据 |
|---|---|---|---|---|
| 1 | L250（213） | `#stats` 统计条 | **SAFE-LITERAL** | 标签全是字面量，数值来自 `.length` / `pickNum` 数字 |
| 2 | L279（242） | `#head-row` 表头 | **SAFE-LITERAL** | `colKeys()` + `COL_LABEL` 均为前端字面量 |
| 3 | L527（458） | `#rows` 空态行 | **SAFE-LITERAL** | `${span}` 是列数，`${msg}` 是三个中文字面量之一 |
| 4 | L531（462） | `#rows` 主表体 | **SAFE-ESCAPED** | `cellsFor()` 链路上所有外部文本都过 `esc()`；残留 `${acc.id}` 为 12 位 hex |
| 5 | L558（489） | `#jobs` 任务卡 | **SAFE-ESCAPED** | 邮箱 / action / error 均 `esc()`；残留 `${j.state}` 是 4 个字面量枚举 |
| 6 | L597（528） | 单行日志 | **SAFE-ESCAPED** | `entry.msg` 过 `esc()`；`${t}` 由 `Date` 生成，字符集不含 HTML 元字符 |
| 7 | L783（676） | `#adopt-list` 挂载候选 | **SAFE-ESCAPED** | email / proxy 过 `esc()`；`value="${a.id}"` 是 12 位 hex |
| 8 | L930（823） | `#imp-counts` 预览计数 | **SAFE-LITERAL** | 键与 class 是字面量，值是 `pickNum()` 数字或数组长度 |
| 9 | L933（826） | `#imp-groups` 预览分组 | **SAFE-ESCAPED** | `previewGroups` → `previewNode`，email 与行号均 `esc()` |
| 10 | L934（827） | `#imp-lists` 冲突/错误/警告 | **SAFE-ESCAPED** | `issueList` 内 line / reason / raw 三处全部 `esc()` |
| 11 | L987（880） | 预览降级占位 | **SAFE-LITERAL** | 硬编码字符串 |
| 12 | L1229（1115） | `#status-filter` 选项 | **SAFE-ESCAPED** | `esc(v)`；残留 `${k}` 是 `STATUS` 的字面量键 |

**总计：SAFE-LITERAL 5 处 · SAFE-ESCAPED 7 处 · RISK 0 处。**

**核心判断**：12 处里没有任何一处把「未经转义的外部文本」拼进 HTML。最可能被利用的导入原文路径（`#import-text` → `/api/accounts/import` → `raw` / `email` / `label`）在渲染端三处全部过 `esc()`，当前版本**不可构造 XSS payload**。

**但**有 5 类插值完全没走 `esc()`，纯粹靠「上游一定是枚举 / 数字 / 自生成 id」这一**约定**才安全。它们不是当下的 RISK，而是防御纵深缺口：一旦上游契约松动，或 `data/db.json` 被手工 / 第三方工具改写，就会立刻变成真 XSS（详见「未转义但受约束的插值」表与修法建议 P0）。

### 未转义但受构造约束的插值（RISK 的潜在入口）

| 插值 | 位置 | 上游来源 | 约束强度 | 一旦违背 |
|---|---|---|---|---|
| `${acc.status}` | L300 → 经 L531/L783 | `store.js` `STATUS` 键（14 项） | **中**：`setStatus(id, status)` 直接 `Object.assign`，无白名单校验，只靠 `runner.js` 调用方守规矩 | `class="chip s-…"` 属性逃逸 → XSS |
| `${j.state}` | L562、L567 | `runner.js` 4 个字面量 | 强 | class / 文本位 → XSS |
| `${acc.id}` | L378、407、416、428、444、460、465、541、787（9 处） | `idForEmail()` = `sha256(email).slice(0,12)` | 强（`db.json` 例外） | 属性逃逸 → XSS |
| `${k}`（statusLabels 键） | L1232 | `store.js` `STATUS` 字面量键 | 强（需服务端被改） | `<option value>` 属性逃逸 |
| `${v}`（stats 数值） | L251 | `.length` / `reduce` 求和 → number | 强 | 文本位 → XSS |

---

## 逐处明细（行号 / 代码摘要 / 插值来源 / 判定 / 依据）

### 1. L250–252（旧 213）`#stats` 统计条 — SAFE-LITERAL

```js
$('#stats').innerHTML = items
  .map(([k, v]) => `<div class="stat${k === '超容' && v ? ' stat-bad' : ''}">${k}<b>${v}</b></div>`)
  .join('');
```

- **插值来源**
  - `${k}`：L237–248 的数组字面量（账号 / 已登录 / 有代理 / 邀请成功 / 支付关闭 / 母号 / 子号 / 未分组 / 超容 / 运行中 / 排队）+ `statCounts()`（L220–231）返回的字面标签。
  - `${v}`：`s.total | s.loggedIn | s.withProxy | s.familySent | s.paymentsClosed | rt.active | rt.queued`（服务端聚合），以及 `statCounts()` 的 `pickNum(...)` 结果。
  - 条件表达式只产出 `' stat-bad'` 或 `''`。
- **判定**：SAFE-LITERAL
- **依据**：`src/store.js` 的 `stats()`（约 L1462–1490）所有字段都是 `arr.length` / `filter(...).length` / `reduce((n,a)=>n+…)` → 必为 number；`runner` 的 active/queued/done/failed 同为计数。`pickNum`（L60）对非 number 回落到默认值。
- **※ 缺口**：`s.total || 0` 这类写法没有类型强制，若服务端把字段返回成字符串（例如日后改成 `String(count)`），会原样落进 `<b>`；`esc()` 一次都没用。属「靠契约」。

### 2. L279–284（旧 242）`#head-row` 表头 — SAFE-LITERAL

```js
head.innerHTML = keys
  .map((k) => {
    if (k === 'check') return '<th class="c-check"><input type="checkbox" id="check-all" /></th>';
    return `<th class="${k === 'actions' ? 'c-actions' : ''}">${COL_LABEL[k] || ''}</th>`;
  })
  .join('');
```

- **插值来源**：`keys = colKeys()`（L256–259，两个硬编码数组）；`COL_LABEL`（L261–270，字面量映射）。签名变化才重绘（`state.headSig`）。
- **判定**：SAFE-LITERAL
- **依据**：无任何外部数据参与。

### 3. L527（旧 458）`#rows` 空态行 — SAFE-LITERAL ★verify-all E 项点名处

```js
const span = colKeys().length;
...
const msg =
  state.filter || state.q
    ? '没有匹配的账号'
    : state.roleAware && state.view === 'children'
      ? '还没有子号'
      : '还没有账号，点右上角「导入账号」';
tbody.innerHTML = `<tr><td colspan="${span}" class="empty">${msg}</td></tr>`;
```

- **插值来源**
  - `${span}`：`colKeys().length` → 7 或 8，number。
  - `${msg}`：**三段中文字面量之一**。注意 `state.filter` 与 `state.q` 只作为**布尔条件**参与，`state.q` 的原文（用户搜索词）**没有**进入这个模板串。
- **判定**：SAFE-LITERAL
- **依据**：`state.q` 是唯一「用户可输入」的邻近变量，但只出现在三元条件位置，不参与插值。逐字符确认：模板串里仅 `${span}` 与 `${msg}` 两个插值，均无外部文本。

### 4. L531–545（旧 462）`#rows` 主表体 — SAFE-ESCAPED

```js
tbody.innerHTML = rows
  .map((desc) => {
    if (desc.kind === 'sep') { /* ... `${desc.count}` ... */ }
    const acc = desc.acc;
    const cls = ['tree-row', `tree-row-${desc.kind}`];
    if (desc.hidden) cls.push('is-hidden');
    return `<tr class="${cls.join(' ')}" data-id="${acc.id}"${
      desc.group?.master?.id ? ` data-parent="${desc.group.master.id}"` : ''
    }>${cellsFor(acc, desc)}</tr>`;
  })
  .join('');
```

- **插值来源**
  - `${span}` number、`${desc.open ? '▾' : '▸'}` 字面量、`${desc.count}` = `standalone.length` number、`${desc.kind}` = `buildRows()`（L483–514）产出的 `'plain' | 'master' | 'child' | 'sep'`。
  - `${cls.join(' ')}`：`'tree-row'` + `tree-row-${desc.kind}` + `'is-hidden'`。
  - `${acc.id}`、`${desc.group?.master?.id}`：账号 id（字符串，**未转义**）。
  - `${cellsFor(acc, desc)}`（L450–481）：委托给 9 个单元格函数，逐个核对如下。

    | 单元格 | 行 | 外部字段 | 是否转义 |
    |---|---|---|---|
    | `accountCell` | L365–396 | `email` / `parentEmail` / `label` / `statusDetail` | 全部 `esc()`（L391、393、395） |
    | `statusChip` | L299–303 | `statusLabel`、`statusDetail` | label / detail `esc()`；**`status` 未转义**（L300 class） |
    | `tzCell` | L338–342 | `timezone` / `locale` | `esc()`（L341） |
    | `proxyCell` | L314–326 | `proxy` / `proxyMasked` / `exitIp` / `country` / `error` | `esc()`（L322、323、325） |
    | `fingerprintCell` | L305–312 | `platform` / `screen` / `memory` / `timezone` / `locale` / `gpu` | `esc()`（L308–310）；`cores` 走 `??` 数字 |
    | `statCell` | L328–336 | `loginOk` / `loginFail` / `familySent` / `paymentsClosed` | 未转义，但写入位置是 `<br>` 之间的文本位且值为计数 number |
    | `lastCell` | L344–363 | `history[0].action`（映射表兜底 `h.action`）、`ts` | `esc(act)`、`esc(fmtTime(...))`（L360–361） |
    | `actionButtons` | L405–448 | `acc.id`、`inviteState`、`slots` | title `esc()`；**`data-id="${acc.id}"` 未转义**；按钮文案全字面量 |
    | `roleBadge` / `slotBadge` / `inviteBadge` | L105–135 | `role` / `inviteState` / 槽位数字 | 分支只产出字面量 class；`inviteBadge` 兜底 `esc(st)` + `esc(label)` |

- **判定**：SAFE-ESCAPED
- **依据**：所有「服务端可控的任意文本」字段（email、label、statusDetail、proxy、proxyInfo.*、fingerprint.*、tz、locale、history.action）都经 `esc()`；未转义的只剩 `acc.id`（12 位 hex）与 `acc.status`（枚举）。id 生成路径见下：

  ```js
  // src/store.js（idForEmail）
  return crypto.createHash('sha256').update(String(email).toLowerCase().trim()).digest('hex').slice(0, 12);
  ```

  字符集 `[0-9a-f]{12}`，无法产生 `"` `<` `>`；且 `/api/accounts/:id` 路由本身限定 `^\/api\/accounts\/([0-9a-f]+)$`（`src/server.js` L438），非 hex 根本路由不到。

### 5. L558–570（旧 489）`#jobs` 任务卡 — SAFE-ESCAPED

```js
$('#jobs').innerHTML =
  jobs.slice(0, 40).map((j) => `<div class="job ${j.state}">
      <span class="dot"></span>
      <span>${esc(byId.get(j.accountId) || j.accountId)} · ${esc(j.action)}
        ${j.error ? `<span class="dim">— ${esc(String(j.error).slice(0, 60))}</span>` : ''}
      </span>
      <span class="dim">${j.state}${j.endedAt && j.startedAt ? ` ${((j.endedAt - j.startedAt) / 1000).toFixed(1)}s` : ''}</span>
    </div>`).join('') || '<div class="job empty-job"><span>暂无任务</span></div>';
```

- **插值来源**：`j` 来自 `/api/accounts` 的 `data.jobs`（`runner.jobList(20)`）或 SSE `jobs`（L1202–1205）。
  - `${esc(byId.get(j.accountId) || j.accountId)}`：邮箱或 accountId → 转义。
  - `${esc(j.action)}` → 转义（`ACTIONS` 枚举，但已防）。
  - `${esc(String(j.error).slice(0,60))}` → 转义。
  - `${j.state}`（class 与文本位，**未转义**）、`${...toFixed(1)}s` 数字。
- **判定**：SAFE-ESCAPED
- **依据**：`src/runner.js` 中 `job.state` 只有 4 个字面量赋值：`'queued'`（L88）、`'running'`（L129）、`'done'` / `'failed'`（L145、L148）。`j.error` 这条最容易带 Google 页面原文的字段已经 `esc()`。

### 6. L597（旧 528）单行日志 — SAFE-ESCAPED

```js
div.className = `log ${entry.level}`;
const t = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
div.innerHTML = `<span class="t">${t}</span> <span class="m">${esc(entry.msg)}</span>`;
```

- **插值来源**：`t` 由 `Date#toLocaleTimeString('zh-CN',{hour12:false})` 生成（形如 `21:56:43`；`Invalid Date` 时为 `Invalid Date`，只含字母与空格）；`entry.msg` 来自 `/api/logs` 与 SSE `log`（L1193），**转义**。
- **判定**：SAFE-ESCAPED
- **依据**：`entry.level` 只用于 `div.className`（DOM 属性赋值，不解析 HTML），即使含引号也只会得到怪 class 名。日志内容是本次审计里最「脏」的数据（含浏览器/Google 侧文案），已 `esc()`。

### 7. L783–794（旧 676）`#adopt-list` 挂载候选 — SAFE-ESCAPED

```js
list.innerHTML = items.length
  ? items.map((a) => `<label class="tree-adopt-item">
      <input type="checkbox" value="${a.id}" />
      <span class="tree-email">${esc(a.email)}</span>
      ${statusChip(a)}
      <span class="dim" style="font-size:11px">${esc(a.proxy ? a.proxyMasked || a.proxy : '直连')}</span>
    </label>`).join('')
  : '<div class="imp-empty">没有可挂载的未分组账号</div>';
```

- **插值来源**：`items = adoptCandidates()`（L767–772）→ `state.model.standalone` → 服务端账号对象。`a.id` 未转义（hex）、`a.email` / proxy `esc()`、`statusChip(a)` 内部 `esc()`。
- **判定**：SAFE-ESCAPED
- **依据**：同 §4 的 id 论证；`a.email` 只经 `esc()`。
- **※ 缺口**：`value="${a.id}"` 位于**双引号属性**内。hex 无引号，安全；若 id 来源变动即为属性逃逸。

### 8. L930–932（旧 823）`#imp-counts` 预览计数 — SAFE-LITERAL

```js
$('#imp-counts').innerHTML = counts
  .map(([k, v, cls]) => `<div class="imp-count ${cls}">${k}<b>${v}</b></div>`)
  .join('');
```

- **插值来源**：`counts`（L924–929）→ `k` 为「新增/更新/跳过/冲突」字面量，`cls` 为 `'ok'|'info'|'muted'|'bad'` 字面量，`v` 为 `pickNum(r.added,0)` / `pickNum(r.conflictCount, conflicts.length)` → **必为 number**。
- **判定**：SAFE-LITERAL
- **依据**：`pickNum`（L60）`typeof v === 'number' && Number.isFinite(v)` 才放行，其余回落默认值 —— 这是全文件最稳的一处。

### 9. L933（旧 826）`#imp-groups` 预览分组 — SAFE-ESCAPED ★verify-all E 项点名处

```js
$('#imp-groups').innerHTML = previewGroups(r.groups);
```

`r.groups` 由 `/api/accounts/import` 返回（`src/store.js` L1392 组装，字段 `master.email` / `children[].email` / `slots` / `overCapacity`）。逐插值判定见「三个重点 helper」章节 —— 结论：email 与行号 `esc()`，mark 为字面量。
- **判定**：SAFE-ESCAPED

### 10. L934–937（旧 827）`#imp-lists` 冲突/错误/警告 — SAFE-ESCAPED ★verify-all E 项点名处

```js
$('#imp-lists').innerHTML =
  issueList('冲突', conflicts, 'bad') +
  issueList('错误', errors, 'bad') +
  issueList('警告', warnings, 'warn');
```

- **插值来源**：`conflicts` / `errors` / `warnings` 来自 import 返回；title 与 cls 是**调用点字面量**。
- **判定**：SAFE-ESCAPED
- **依据**：`issueList` 内三处插值 `esc(line)`、`esc(truncate(reason,120))`、`esc(truncate(raw,60))` 全覆盖，全文见「三个重点 helper」。

### 11. L987（旧 880）预览降级占位 — SAFE-LITERAL

```js
$('#imp-groups').innerHTML = '<div class="imp-empty">无预览数据，可直接导入</div>';
```

- **判定**：SAFE-LITERAL（硬编码，零插值）。注意同一 `catch` 分支里 `#imp-counts` / `#imp-lists` 直接置 `''`（L986、L988）。

### 12. L1229–1233（旧 1115）`#status-filter` 选项 — SAFE-ESCAPED

```js
sel.innerHTML =
  '<option value="">全部状态</option>' +
  Object.entries(labels)
    .map(([k, v]) => `<option value="${k}">${esc(v)}</option>`)
    .join('');
```

- **插值来源**：`labels = cfg.meta.statusLabels`，服务端 `src/server.js` L723 `statusLabels: STATUS`；`STATUS` 定义在 `src/store.js` L15–30（14 个键：`pending | launching | running | logged_in | otp_required | sms_required | needs_verification | captcha | bad_password | blocked | suspended | logged_out | closed | error`）。
- **判定**：SAFE-ESCAPED
- **依据**：`v`（中文标签）已 `esc()`；`k` 未转义但字符集 `[a-z_]`，且来自代码字面量。
- **※ 缺口**：这是**唯一**一处「服务端 JSON 的 object key 进入属性位且不转义」的地方。若 `STATUS` 日后由配置/数据库驱动，键里带 `"` 即属性逃逸。

---

## 三个重点 helper

### A. L527 的 `${span}` 与 `${msg}`（verify-all E 项）

- `${span}` = `colKeys().length` → `7 | 8`（number），决定性来源是 `state.roleAware`。
- `${msg}` = 三元表达式，候选值仅三条中文字面量：`'没有匹配的账号'` / `'还没有子号'` / `'还没有账号，点右上角「导入账号」'`。
- 关键点：`state.q`（用户搜索框原文）与 `state.filter` **只作为条件参与判断**，不进插值；`truncate()` 也未参与。**SAFE-LITERAL，无攻击面。**

### B. `previewGroups(groups)` — L883–897 原文

```js
function previewGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) return '<div class="imp-empty">没有可预览的分组</div>';
  return groups
    .map((g) => {
      const master = g.master || g.parent || (g.email ? { email: g.email, isNew: g.isNew } : null);
      const children = g.children || g.items || g.childs || [];
      const standalone = g.standalone || [];
      const rows = [];
      if (master) rows.push(previewNode(master, 0));
      children.forEach((c) => rows.push(previewNode(c, 1)));
      standalone.forEach((s) => rows.push(previewNode(s, 0)));
      return `<div class="imp-group">${rows.join('') || '<div class="imp-empty">空分组</div>'}</div>`;
    })
    .join('');
}
```

`previewGroups` 自身**零插值**（只拼 `rows.join('')` 与字面量），安全性 100% 取决于 `previewNode`。其原文（L869–881）：

```js
function previewNode(item, depth = 0) {
  const email = typeof item === 'string' ? item : item?.email || item?.account || item?.value || '(未识别)';
  const fresh = isNewItem(item);
  const mark =
    fresh === null
      ? ''
      : `<span class="imp-mark ${fresh ? 'imp-mark-new' : 'imp-mark-exist'}">${fresh ? '新' : '已存在'}</span>`;
  const line = typeof item === 'object' && item ? (item.line ?? item.lineNo ?? null) : null;
  const meta = line != null ? `<span class="imp-meta">第 ${esc(line)} 行</span>` : '';
  return `<div class="imp-node${depth ? ' imp-child' : ''}">${depth ? '<span class="tree-branch">└</span>' : ''}${mark}<span class="imp-email">${esc(
    email
  )}</span>${meta}</div>`;
}
```

逐插值：

| 插值 | 来源 | 判定 |
|---|---|---|
| `${depth ? ' imp-child' : ''}` | 调用点传 `0` / `1` | 字面量 |
| `${depth ? '<span class="tree-branch">└</span>' : ''}` | 同上 | 字面量 |
| `${fresh ? 'imp-mark-new' : 'imp-mark-exist'}` | `isNewItem()` 布尔 | 字面量 class |
| `${fresh ? '新' : '已存在'}` | 同上 | 字面量 |
| `${esc(email)}` | **导入文本里的 email 或 `item.value` 原文** | 已转义 ✅ |
| `${esc(line)}` | 导入文本行号（服务端 `Number`/原始值） | 已转义 ✅ |

**结论：SAFE-ESCAPED。**`email` 是这条链上唯一能塞任意文本的字段（服务端 `parseLine` 的 `email` 来自粘贴文本），而它在输出点被 `esc()` 包裹，且 `esc` 连 `'` 都转，属性/文本两种上下文都安全。

### C. `issueList(title, arr, cls)` — L899–918 原文

```js
function issueList(title, arr, cls) {
  if (!Array.isArray(arr) || !arr.length) return '';
  const items = arr
    .map((it) => {
      const line = it?.line ?? it?.lineNo ?? it?.row ?? it?.index ?? '?';
      const reason =
        it?.reason ||
        it?.message ||
        it?.error ||
        it?.detail ||
        (typeof it === 'string' ? it : JSON.stringify(it));
      const raw = it?.text || it?.raw || it?.source || it?.original || it?.value || '';
      return `<li><span class="imp-line">第 ${esc(line)} 行</span><span class="imp-reason">${esc(
        truncate(reason, 120)
      )}</span>${raw ? `<span class="imp-raw">${esc(truncate(raw, 60))}</span>` : ''}</li>`;
    })
    .join('');
  return `<details class="imp-issues imp-${cls}" ${cls === 'bad' ? 'open' : ''}>
    <summary>${title}（${arr.length}）</summary><ul>${items}</ul></details>`;
}
```

逐插值：

| 插值 | 来源 | 判定 |
|---|---|---|
| `${esc(line)}` | 服务端 `line` 字段（数字或 `'?'`） | 已转义 ✅ |
| `${esc(truncate(reason, 120))}` | `reason` / `message` / `error` / `detail`，或 `JSON.stringify(it)` 整体 | 已转义 ✅（`truncate` 先 `String()` 归一，再 `esc`） |
| `${esc(truncate(raw, 60))}` | **`it.text / it.raw / it.source / it.original / it.value` —— 导入行原文** | 已转义 ✅ |
| `${title}` | 调用点字面量（冲突/错误/警告） | 字面量 ✅ |
| `${arr.length}` | number | ✅ |
| `${cls}`（`imp-${cls}`） | 调用点字面量 `bad` / `warn` | 字面量 ✅ |

**结论：SAFE-ESCAPED。** 这是全文件最危险的字段（`raw` = 用户粘贴的原始行，`store.js` L413/L738/L741/L749 用 `raw: trimmed` 保存），但输出前经过 `truncate` → `esc` 两道，无法闭合标签或打断属性。

---

## 转义函数评估

定义（`public/app.js` L44–45，全文）：

```js
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
```

| 检查项 | 结论 |
|---|---|
| 覆盖 `<` `>` `&` | ✅ 全部覆盖 |
| 覆盖 `"` | ✅ `&quot;` → 双引号属性安全 |
| 覆盖 `'` | ✅ `&#39;` → 单引号属性也安全（很多实现漏这个） |
| 是否 `textContent` 实现 | ❌ 是正则替换，不是 DOM 序列化。对本文件的**文本位 / 双引号属性位**足够；对 URL（`href`/`src`）、JS（`on*`）、CSS（`style`）上下文**不成立** |
| 是否漏 `/` | 不必转（HTML5 文本与属性上下文不需要；仅在 `</script>` 内联时有关，本文件无内联脚本） |
| 是否漏反引号 | 不必转（只有进入 JS 字符串上下文才有意义；本文件模板串是编译期结构，值不在其中再解析） |
| 双重转义风险 | 无。单次 `String#replace` 全字符类替换，替换结果不会被再次扫描，`&amp;` 不会被二次转成 `&amp;amp;` |
| 空值/非字符串 | `String(s ?? '')` 正确兜住 `null` / `undefined` / `0` / 对象（→ `[object Object]`，无注入） |
| 使用密度 | 全文 37 处 `esc(` 调用（`Select-String -Pattern 'esc\(' -AllMatches`） |

**评价**：实现完备、写法正确，覆盖 HTM L 注入所需的全部 5 个元字符。唯一的结构性弱点是**依赖调用者有意识地调用**——本报告里 5 类「未转义但受约束」的插值正是漏调的产物。另建议把名字从 `esc` 改成 `escapeHtml`，避免被误当作「通用 sanitizer」用于 URL/JS 上下文。

---

## 导入原文路径追踪

追一条完整链路：`#import-text` 粘贴文本 → 预览 → 渲染。

```
public/index.html:109   <textarea id="import-text">
        │  .value（用户原文，可含 <img src=x onerror=…>）
        ▼
app.js:941  doPreview()  const text = $('#import-text').value
app.js:951  POST /api/accounts/import  { text, defaults, dryRun:true }
        ▼
server.js:395  if (method === 'POST' && p === '/api/accounts/import')
server.js:399  importAccounts(body.text, body.defaults || {}, { dryRun })
        ▼
store.js:413   const raw = String(line ?? '').trim();        // 每行原文
store.js:738   return { kind:'error', reason:'no_email', raw: trimmed, sep };
store.js:749   raw: trimmed,                                 // 解析结果携带原文
store.js:1392  result.groups.push({ master:{email,id,isNew}, children:[…], slots, overCapacity })
        ▼
server.js normalizeImportResult(result, dryRun)  // 只补默认值，不改文本
        ▼
app.js:955  state.preview = r;  renderPreview(r)
app.js:933  $('#imp-groups').innerHTML = previewGroups(r.groups)   // email → esc()
app.js:934  $('#imp-lists').innerHTML  = issueList('冲突', conflicts,'bad') + …  // raw → esc()
```

| 承载字段 | 服务端入口 | 前端出口 | 是否转义 |
|---|---|---|---|
| `groups[].master.email` / `children[].email` | 粘贴文本的邮箱列 | `previewNode` L878 `esc(email)` | ✅ |
| `errors/conflicts/warnings[].raw` | 粘贴行原文（`raw: trimmed`） | `issueList` L913 `esc(truncate(raw,60))` | ✅ |
| `errors/conflicts/warnings[].reason` | 服务端常量 + 少量拼串（含 `r.parentEmail`） | `issueList` L911 `esc(truncate(reason,120))` | ✅ |
| `errors[].line` | 行号 | `issueList` L911 `esc(line)` | ✅ |
| `label`（行内无法识别的 leftover） | `store.js:722` `rec.label = leftovers.join(' ')`；`store.js:730` | 落库 → `accountView.label` → `accountCell` L392–393 `esc(detailText)` | ✅ |
| `email`（落库后的主键显示） | import → `makeAccount({email})` | `accountCell` L395 `esc(acc.email)` | ✅ |
| `proxy` / `password` / `totp` | 粘贴文本字段 | `proxyCell` L325 `esc()`；password/totp 从不渲染 | ✅ |

**结论**：导入原文这条最可能被利用的入口已经被完整封住——**预览页、分组树、问题列表、落库后的账号行**四个出口全部过 `esc()`。特别确认 `label`（`store.js:722` 把无法解析的 leftover 整段塞进 label）最终走 `accountCell`，有 `esc()`。

反例（已确认**不是**注入面）：`#import-preview`（L132，`<span>`）、`#imp-degrade`（L140）、`#adopt-hint`、`#cfg-meta`、`#toast`、`#runtime`、`#sel-info` 全部用 `textContent` 赋值（app.js L82、573、588、848、851、861、949、970、980、990、1019、1037、780、677），服务端原文直接落地也安全。

---

## 其它检查（index.html 内联事件 / src 扫描）

### 1. `public/index.html` 内联事件属性

```
Select-String -Path public\index.html -Pattern 'on(click|change|input|submit|load|error|focus|blur|mouseover|keydown|keyup|keypress)\s*='
→ 0 命中
```

| 检查项 | 结果 |
|---|---|
| `onclick=` / `onchange=` / `oninput=` 等内联事件属性 | **0 处** |
| 内联 `<script>…</script>` | **0 处**；只有 L219 `<script src="/app.js" type="module">` |
| `javascript:` 伪协议 | **0 处** |
| `href` / `src` | 仅 `href="data:,"`（favicon，L7）、`href="/style.css"`（L8）、`src="/app.js"`（L219），全为固定值 |
| `contenteditable` | 0 处 |
| CSP / `http-equiv` | **无**（`src/server.js` 也未设 `Content-Security-Policy`） |

事件绑定全部走 `element.onclick = …` 属性赋值（app.js `bind()` L1047–1188），不产生 HTML 字符串，天然无注入面。

### 2. `src/**` innerHTML 扫描（复核 verify-all 的「0 处」结论）

```
Select-String -Path src\*.js,src\**\*.js -Pattern 'innerHTML|outerHTML|insertAdjacentHTML|document\.write'
→ src\google\common.js:L96   return /devicephoneverification\/begin\?/.test(document.documentElement.innerHTML || '');
→ src\google\common.js:L259  const html = document.documentElement.innerHTML;
```

| 项 | 结果 |
|---|---|
| `innerHTML` **赋值** | **0 处** ✅（verify-all 的说法成立） |
| `innerHTML` **读取** | 2 处（`src/google/common.js` L96、L259），是把 Google 页面 DOM 读成字符串做正则判断，不写回 DOM，无注入面 |
| `outerHTML` / `insertAdjacentHTML` / `document.write` | 0 处 |
| 服务端是否输出 HTML | 否。`src/server.js` 只 `sendJson` + 静态文件（`/app.js`、`/index.html`、`/style.css`），无模板拼接 |

### 3. 其它潜在 sink（顺带确认）

| sink | 位置 | 结论 |
|---|---|---|
| `window.confirm(...)` | app.js L825 | 纯文本弹窗，无 HTML 解析 |
| `JSON.parse` + 展开合并 | L1193、L1196、L1203、L1207 | 只进 `state`，最终渲染仍过上述 12 处 |
| `element.className = \`log ${entry.level}\`` | L595 | 属性赋值，非 HTML |
| `new Date(...)` 派生文本 | L596、L361 | 字符集受限 |
| `style` 内联属性 | L332、L360、L790 | 固定 `font-size:11px` 字面量 |

**范围外旁证**（顺手交叉验证，未深审）：`gugugaga-desktop/renderer/app.js`（95,144 bytes，Electron 渲染层的另一份前端）全文件 `innerHTML` 命中 **0 处**（`-AllMatches` 计数 0）。它不在本次 12 处清单内，只说明「另一个前端也没走 innerHTML」，不作为结论依据。

---

## 修法建议（按优先级）

> 以下均为建议，未改动任何代码。当前无 RISK，故 P0 是**防御纵深**（把「靠契约」变成「靠代码」），成本极低。

### P0 — 把 5 类未转义插值补上转义/白名单（不改行为，只加壳）

| # | 位置 | 现状 | 最小修法 |
|---|---|---|---|
| 1 | L300 `statusChip` | `const cls = \`s-${acc.status}\`;` | `const cls = \`s-${esc(acc.status)}\``；更严谨可白名单：`const s = Object.hasOwn(FAMILY_STATE_LABEL, …)` 思路同理，或 `const s = /^[a-z_]+$/.test(String(acc.status)) ? acc.status : 'error'` |
| 2 | L562、L567 `renderJobs` | `<div class="job ${j.state}">` / `${j.state}` | 两处都改 `${esc(j.state)}` |
| 3 | L378、407、416、428、444、460、465、541、787 | `data-id="${acc.id}"` / `data-toggle` / `data-check` / `data-check-master` / `data-adopt` / `data-release` / `value="${a.id}"` / `data-parent` | 统一改成 `${esc(acc.id)}`。id 是 hex，`esc()` 零副作用 |
| 4 | L1232 | `<option value="${k}">` | `<option value="${esc(k)}">${esc(v)}</option>` |
| 5 | L251 | `<b>${v}</b>` | `<b>${pickNum(v, 0)}</b>`（`pickNum` 已在 L60 定义）；或改为 `items.map(...)` 时先归一 |

### P1 — 从「调用者负责」改成「结构上不可能」

1. **`previewNode` / `issueList` / `renderJobs` 三处改为 `createElement` + `textContent` 构造**。这是最脏的三块（导入原文、日志、任务错误），改成节点构造后，即使日后有人新增字段也漏不出转义：
   ```js
   // 以 issueList 的 raw 为例
   const span = document.createElement('span');
   span.className = 'imp-raw';
   span.textContent = truncate(raw, 60);   // 无需 esc
   ```
2. **服务端补 status 白名单**：`src/store.js` 的 `setStatus(id, status, detail)`（L1507）里加 `if (!Object.hasOwn(STATUS, status)) status = 'error';`。这一条能把 L300 的约束从「靠 14 个调用点守规矩」升级为「服务端强制」。
3. **`db.json` 载入处做形状校验**：`applyAccountDefaults()`（`src/store.js`）目前只归一 role/capacity/inviteState/stats，不校验 `status` 与 `id`。补两条：`id` 必须匹配 `/^[0-9a-f]{12}$/`，`status` 必须 ∈ `STATUS`。这是唯一能让现有未转义插值真正落地的路径（手工/脚本改写 `data/db.json`）。
4. **给 `esc` 加一条自测**（`node --test` 或脚本末尾断言）：
   ```js
   if (esc(`<img src=x onerror=1>'"/&`) !== '&lt;img src=x onerror=1&gt;&#39;&quot;/&amp;') throw new Error('esc broken');
   ```
5. **重命名 `esc` → `escapeHtml`**，并加一行注释「仅适用于 HTML 文本与引号属性，不适用于 URL / JS / CSS 上下文」，防止后续被误用。

### P2 — 传输层兜底

1. **加 CSP**。`public/index.html` 无 CSP，`src/server.js` 也未发送该头。建议在静态 HTML 响应加：
   ```
   Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'
   ```
   注意 `style-src` 需 `'unsafe-inline'`，因为 app.js 有 3 处内联 `style="font-size:11px"`（L332、L360、L790）；若先把它们抽成 class（如 `.fs-11`），就能收紧到 `style-src 'self'`。
2. **给 `title` 属性统一走 `esc`**——目前已经是，保持即可。

---

## 验收核对（自跑命令与输出）

### 1. 全部 `innerHTML` 命中行号（`Select-String -Pattern 'innerHTML' -Context 0,1`）

```
L250: $('#stats').innerHTML = items
L279: head.innerHTML = keys
L527: tbody.innerHTML = `<tr><td colspan="${span}" class="empty">${msg}</td></tr>`;
L531: tbody.innerHTML = rows
L558: $('#jobs').innerHTML =
L597: div.innerHTML = `<span class="t">${t}</span> <span class="m">${esc(entry.msg)}</span>`;
L783: list.innerHTML = items.length
L852: $('#imp-counts').innerHTML = '';
L853: $('#imp-groups').innerHTML = '';
L854: $('#imp-lists').innerHTML = '';
L930: $('#imp-counts').innerHTML = counts
L933: $('#imp-groups').innerHTML = previewGroups(r.groups);
L934: $('#imp-lists').innerHTML =
L986: $('#imp-counts').innerHTML = '';
L987: $('#imp-groups').innerHTML = '<div class="imp-empty">无预览数据，可直接导入</div>';
L988: $('#imp-lists').innerHTML = '';
L1185: $('#logs').innerHTML = '';
L1229: sel.innerHTML =
```

共 18 处命中，其中**非空赋值 12 处**（250、279、527、531、558、597、783、930、933、934、987、1229），空串/占位 6 处（852、853、854、986、988、1185，另 987 计入非空但为字面量）。与报告清单**逐一对齐，无遗漏**。

> 注：1185 处 `$('#logs').innerHTML = ''` 是清空日志，L988/L986/L852–854 同为清空；均无插值。

### 2. `esc()` 定义原文

见「转义函数评估」章节（L44–45 全文已贴）。

### 3. `previewGroups` / `issueList` 函数体原文

见「三个重点 helper」B、C 两节（含 `previewNode`，因 B 的安全性完全依赖它）。

### 4. 机器化插值提取（防人眼漏看）

对 12 处 template literal 逐个抽取 `${…}` 并标记是否含 `esc(` / helper 调用：

```
L250-252 [RAW] ${k==='超容'&&v?…}  [RAW] ${k}  [RAW] ${v}
L279-284 [RAW] ${k==='actions'?…}  [OK ] ${COL_LABEL[k]||''}
L527     [RAW] ${span}  [RAW] ${msg}
L531-543 [RAW] ${span} ${desc.open?…} ${desc.count} ${desc.kind} ${cls.join(' ')} ${acc.id} ${…master.id…} [OK ] ${cellsFor(…)}
L558-570 [RAW] ${j.state} [OK ] ${esc(byId…)} [OK ] ${esc(j.action)} [OK ] ${…esc(j.error)…} [RAW] ${j.state} [RAW] ${…toFixed(1)}s
L597     [RAW] ${t}  [OK ] ${esc(entry.msg)}
L783-794 [RAW] ${a.id} [OK ] ${esc(a.email)} [OK ] ${statusChip(a)} [OK ] ${esc(proxy)}
L930-932 [RAW] ${cls} [RAW] ${k} [RAW] ${v}
L933     （0 插值，委托 previewGroups）
L934-937 （0 插值，委托 issueList）
L987     （0 插值，字面量）
L1229-1233 [RAW] ${k}  [OK ] ${esc(v)}
```

`RAW` 标记共 17 个，逐个已在「逐处明细」中确认为**字面量 / 数字 / 枚举 / hex id / Date 派生**，无一接受任意文本。

### 5. 字节数与判定统计

| 项 | 值 |
|---|---|
| 本报告字节数 | **37392** bytes（607 行，实测 `(Get-Item docs\SECURITY-REVIEW.md).Length`） |
| SAFE-LITERAL | **5**（L250、L279、L527、L930、L987） |
| SAFE-ESCAPED | **7**（L531、L558、L597、L783、L933、L934、L1229） |
| RISK | **0** |
| 合计 | **12** |
| 未转义但受约束的插值 | 17 个 `RAW`（分布见上），关键 5 类见摘要表 |

---

## 复核局限

1. **未做动态验证**：任务约束禁止起服务/起浏览器，故全部结论来自静态数据流分析，**没有**真的往 `#import-text` 里粘 `<img src=x onerror=alert(1)>` 看是否会弹窗。若要闭合，最短路径是：起 `npm start` → 导入框粘贴 payload → 观察预览区 DOM。静态结论的置信度依赖「服务端 `importAccounts` 不额外改写 `raw`/`email`」这一前提，已读代码确认（`raw: trimmed`），但未在运行时抓包核对。
2. **未验证 SSE 运行时载荷**：`/api/events` 的 `job` / `jobs` / `account` 事件体只按 `src/runner.js` 静态取值判定 `j.state` 是 4 个枚举；未抓真实事件流确认。
3. **`db.json` 篡改场景未实测**：`data/db.json` 若被手工或第三方写入 `{"id":"x\" onmouseover=\"…","status":"x\" …"}`，L531/L300 的属性逃逸会成立。这属于「本地信任边界被破」的前提，未做 PoC。
4. **抓的是漂移后的版本，且旁证文件仍在被改**：`public/app.js` 正被另一会话修改（LastWriteTime 21:51:28，本报告快照 21:56:43）。若对方继续编辑，行号会再次漂移；请以本报告贴出的代码片段内容定位，而不是只信行号。`src/**` 同样在被并发编辑（实测 `src/runner.js` 21:56:20、`src/config.js` 21:57:50 有写入），报告引用的两个关键旁证已在 21:57 复验：`runner.js` 的 `job.state` 仍只有 `queued/running/done/failed` 四个字面量（L89/L130/L136/L146/L149），`store.js` 的 `STATUS` 仍是 14 个字面量键（文件 mtime 21:42:27，早于本次读取）。其余 `src` 引用未逐条复验。
5. **未审范围**：`public/style.css`（仅确认为静态样式）、`samples/`、`scripts/`、`desktop/`、`gugugaga-desktop/`、`analysis/`、`profiles/`、`config/`、`node_modules/` 均不在本次 12 处清单内，未做 XSS 审计；`src/**` 只做了 sink 扫描（`innerHTML` 等），未做完整代码审计。
6. **`esc` 的语义边界**：本次只按「HTML 文本 + 引号属性」两种上下文判定。若日后把 `esc()` 的结果放进 `href="javascript:…"`、内联 `on*`、或 `<style>` 里，本报告的 SAFE 结论**不适用**。
7. **`truncate()` 的 Unicode 截断**：`t.slice(0, n)` 可能切断代理对（emoji），只影响显示，不影响安全，未计入缺陷。
