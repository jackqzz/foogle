# VERIFY —— 一条命令跑完全部自检

三个入口，从上到下粒度递增：

| 命令 | 跑什么 | 起浏览器 | 典型耗时 | 什么时候用 |
|---|---|---|---|---|
| `npm test` | `scripts/test-parser.js`：解析器 / 账号模型 / 导入 / 迁移（用例数随支线增长，当前 100+） | 否 | ~0.2s | 改 `src/store.js`、解析规则、导入逻辑时的最快反馈 |
| `npm run test:totp` | `scripts/test-totp.js`：TOTP 算法与 RFC 6238 向量（36 条） | 否 | ~0.1s | 改 `src/totp.js` 或怀疑验证码算错时 |
| `npm run verify` | **上面两个 + 五项静态契约检查**，一张表汇总 | 否 | ~0.3s | 提交前必跑；改 `src/server.js` / `src/runner.js` / 前端时唯一需要的那条 |

`npm test` 和 `npm run test:parser` 是同一条命令（`test` 保持历史语义指向 test-parser）。

`npm run verify` 等价于 `node scripts/verify-all.mjs`，零依赖、纯 Node、不联网、不起 Chrome、不写 `data/db.json`。

---

## 1. `npm run verify` 做了什么

两段：

1. **跑子脚本**（`child_process.spawnSync`，输出原样转发，单条 120s 超时）
   - `node scripts/test-parser.js`
   - `node scripts/test-totp.js`
   - 超时记 `TIMEOUT` 并**继续**跑下一个，不会中断整体
2. **静态契约检查 A~E**：只读文件文本 + 正则，**绝不 import 业务模块**
   （`src/*.js` 顶层就有副作用：`bootstrapSettings()`、`ensureRuntimeDirs()`、起 http server，import 一次等于把服务跑起来）

### 五项静态检查各查什么

| 项 | 检查内容 | 判定 | 抓的是什么事故 |
|---|---|---|---|
| **A 路由 vs 动作** | 从 `src/server.js` 的 `action === 'xxx'` 分派点与 `/api/accounts/:id/:act` 路由字符类出发，和 `src/runner.js` 的 `export const ACTIONS` 比对 | **FAIL** | 后端分派了某个动作、`runner.js` 却不认识 → 前端点下去必然 400「未知动作」 |
| **B store 导出 vs server import** | 解析 `src/server.js` 顶部 `import { ... } from './store.js'` 的名字集合，逐个到 `src/store.js` 找 `export function` / `export async function` / `export const` / `export class` / `export {}` | **FAIL** | store 改名/搬函数后 server 还按老名字 import → 进程启动即 `SyntaxError: does not provide an export named`，服务起不来 |
| **C 前端接口 vs 注册路由** | 从 `public/app.js` 与 `gugugaga-desktop/renderer/app.js` 抓 `` `/api/...` `` 字面量（`${...}` 归一成 `:x`），与服务端路由模式集合做前缀可匹配判定 | **WARN** | 前端已经在调、服务端还没实现；或路径拼错 |
| **D accountView 字段完整性** | 定位 `accountView()` 函数体，检查返回键里有没有 `role` / `parentId` / `parentEmail` / `capacity` / `inviteState` / `groupKey` / `slots` | **WARN** | 母子账号模型字段漏在视图外 → 前端读到 `undefined`、分组/容量显示空白 |
| **E 危险写法扫描** | `src/**/*.js` 与 `public/*.js` 里的 `innerHTML =`（非 `= ''`）、`eval(`、`new Function(`，给文件+行号 | **WARN** | XSS 汇聚点；给后续 review 一张清单，不是说这些都必须改 |

A/B 是 **FAIL**：它们代表「跑起来就坏」的硬断裂。C/D/E 是 **WARN**：可能是有意的（前端先行）、可能是风格问题，需要人看一眼。

### A 的两个细节（判定口径）

- `focus` / `proxy-check` / `fingerprint` 是 **server 本地动作**：它们在 `if (!ACTIONS.includes(action))` 门禁**之前**就被 `return` 掉，不进 runner。判定方式是「该 `action === 'x'` 出现在第一条 ACTIONS 门禁行之后吗」——在门禁之前 = 本地动作，免检；在门禁之后 = 必须出现在 `ACTIONS` 里。
- 反向也查：`ACTIONS` 里的每个动作必须能被路由字符类（当前 `[a-z-]+`）匹配。否则该动作**永远进不来**（写进数组也白写）。

### C 的匹配口径

服务端模式集合 = `p === '/api/x'` 这类字面量 + `p.match(/^\/api\/...$/)` 这类正则（捕获组归一成 `:x`）。
前端路径分段比：段数相等且逐段相等/为通配 = 精确命中；服务端模式是前端路径的前缀 = 前缀命中（会额外提示「只靠前缀匹配」）。
不匹配才 WARN，并带上 `文件:行号`。

### D 的注意点

`slots` 只在 `role === 'master'` 时挂到 view 上（`if (role === 'master') view.slots = ...`），所以前端读 `acc.slots` 必须容忍 `undefined`。这条不算缺陷，但每次都会以 WARN 形式提醒一次。

---

## 2. 怎么读输出

```
检查项                        | 结果 | 详情
------------------------------+------+--------------------------------------------
子脚本 test-parser.js         | PASS | 通过 108/108
子脚本 test-totp.js           | PASS | 通过 36/36
A 路由 vs 动作                | PASS | ACTIONS 11 个 · 本地动作 3 个 · 差集 0
B store 导出 vs server import | PASS | 导入 7 个全部有导出（store.js 共导出 27 个）
C 前端接口 vs 注册路由        | PASS | 33 处调用 / 服务端模式 18 个 · 全部可匹配
D accountView 字段完整性      | WARN | 7/7 个字段齐（src/server.js） · slots 条件挂载
E 危险写法扫描                | WARN | 12 处：src 0 / 前端 12（扫描 20+ 个文件）
------------------------------+------+--------------------------------------------
[D] D accountView ... —— 0 FAIL / 1 WARN
  WARN slots 仅在 role === "master" 时挂到 view 上；…
```

> 上面是某一次实际输出的样子。**用例数、文件数会随实现支线变化**，以你自己跑出来的数字为准；这一节讲的是怎么读，不是基线。

- 表格是概览；表格下面按检查项展开 `FAIL` / `WARN` 明细，每条都带 `文件:行号`。
- 子脚本的原始 `[PASS]/[FAIL]` 输出会**整段透出**在表格之前，失败时按它的用例名定位。
- 末行固定是汇总：`汇总: X PASS / Y FAIL / Z WARN / SKIP N`。
  - `SKIP` = 被 `--only` 排除，或缺文件。
  - `TIMEOUT` 在汇总里并入 **FAIL**（红项标注为 `parser:TIMEOUT`）。

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 没有 FAIL/TIMEOUT —— **可以仍有 WARN** |
| `1` | 至少一个 FAIL 或 TIMEOUT |
| `2` | 参数错误（`--only` 写了不认识的名字等） |

> WARN 不影响退出码，这是刻意的：C/D/E 里有一部分是「已知且可接受」。CI 上要收紧就自己 grep `WARN`，别靠退出码。

---

## 3. 参数

```powershell
# 只看静态契约（不跑子脚本）
node scripts/verify-all.mjs --only=contract

# 只跑两个子脚本
node scripts/verify-all.mjs --only=parser,totp

# 机器可读：stdout 最后一行是 VERIFY_JSON {...}
node scripts/verify-all.mjs --only=contract --json

# 单条子脚本超时（默认 120000ms，最小 1000ms）
node scripts/verify-all.mjs --timeout=30000

node scripts/verify-all.mjs --help
```

> **坑（实测 npm 11.6.2）：`npm run verify -- --only=contract` 不可靠。**
> `--only` 和 `--json` 都是 npm 自己的配置键名，npm 会在转发前把它们吞掉——脚本收不到，会静默按「全量」跑。
> 两条可靠用法：
>
> ```powershell
> node scripts/verify-all.mjs --only=contract          # 1) 直接调 node，参数一定到
> $env:VERIFY_ONLY='contract'; npm run verify          # 2) 走环境变量，npm 不改写
> ```
>
> 等价环境变量：`VERIFY_ONLY` / `VERIFY_JSON=1` / `VERIFY_TIMEOUT`。
> `--timeout` 例外：它不在 npm 的配置表里，`npm run verify -- --timeout=5000` 能正常透传。

### `--json` 的形状

最后一行形如 `VERIFY_JSON {"tool":"gugugaga-verify-all","version":1,"ok":false,"exitCode":1,...}`，字段：

```
ok, exitCode, startedAt, durationMs, node, only, timeoutMs
summary: { pass, fail, warn, skip, failIds: ["A:FAIL", ...] }
results: [{ id, title, kind, status, detail, ms, exitCode, tally, items: [
             { level: "FAIL"|"WARN", msg, file, line, kind }
          ] }]
```

消费方式（取最后一行再 parse，前面的表格是给人看的）：

```powershell
$lines = node scripts/verify-all.mjs --json | Select-Object -Last 1
$obj = ($lines -replace '^VERIFY_JSON ', '') | ConvertFrom-Json
$obj.summary
```

```bash
node scripts/verify-all.mjs --json | tail -1 | sed 's/^VERIFY_JSON //' | jq .summary
```

---

## 4. 会起浏览器的脚本（**不在**默认 verify 路径里）

这几个需要真 Chrome（`playwright-core` + 本机 Chromium 内核），慢、依赖图形环境，所以刻意没串进 `npm run verify`：

| 命令 | 脚本 | 说明 |
|---|---|---|
| `npm run selftest` | `scripts/selftest.js` | 11 项指纹自检（headless） |
| `npm run selftest:headed` | `scripts/selftest.js --headed` | 同上，带窗口 |
| `npm run audit` | `scripts/fp-audit.js` | 指纹审计，产出 `docs/fp-audit.json` |
| `npm run audit:live` | `scripts/fp-audit.js --live` | 同上，连真实浏览器会话 |
| `npm run selftest:qr` | `scripts/qr-downgrade-selftest.js` | 二维码降级自检 |
| `npm run selftest:qr:env` | `scripts/qr-downgrade-browser-selftest.js` | 二维码降级（浏览器版） |

判定归属要记牢：**`npm run verify` 红了 = 逻辑/契约问题；`npm run selftest` 红了才可能是 Chrome、profile、代理之类环境问题。**

---

## 5. 当前已知红项 / 红项归因

**最近一次实测（2026-12-01 21:49，node v24.21.0）：`npm run verify` = 5 PASS / 0 FAIL / 2 WARN（288ms），退出码 0。**
`test-parser` 108/108、`test-totp` 36/36 全绿；两个 WARN 是 D 的 `slots` 条件挂载与 E 的 `innerHTML` 清单，均为已知、非阻断。
（用例数在涨——同一晚从 91 涨到 108——所以别把具体数字当基线，跑一遍看有没有 `FAIL`。）

**历史背景（重要，别再去环境里瞎找）**：`test-parser.js` 曾有一批用例红在等 `src/store.js` 补齐实现（当时 74/87），具体是这几类——

- `2fa=` 键值形态的密钥识别
- 段头分组（`[master]` / `=== email ===` / `#master`）与缩进子号
- `role` 归一化（母/子/成员/主 → master/child/standalone）
- 导入 `dryRun`（不写库、不落盘）
- `stats()` 新字段
- `listAccounts({ role })` 过滤
- 删除母号时子号降级为 `standalone` + 写 history

**这类红项是 `src/store.js` 的实现缺口，属于进行中的开发任务，不是环境问题。** 遇到它们不要升级 node、不要重装依赖、不要怀疑 `data/db.json` 被写脏（`test-parser.js` 自己会在结尾核对真库字节数并还原），直接去 `src/store.js` 补实现。

同理，A/B 报 FAIL 时先看是不是刚改过 `src/server.js` 或 `src/runner.js` 的分派/导出名——那两个检查的存在意义就是拦住这类断裂。

---

## 6. 改了 src 之后，最少跑哪两条

```powershell
npm test          # 1) 解析器/账号模型有没有被改坏（最快反馈）
npm run verify    # 2) 全量：totp + A~E 静态契约，提交前必跑
```

只改 `src/server.js`、`src/runner.js` 或前端（`public/**`、`gugugaga-desktop/renderer/**`）时，第 1 条可以省，直接 `npm run verify`——A/B/C/E 会立刻告诉你是哪个动作、哪个导出、哪条接口、哪一行断的。

改 `src/totp.js` 时反过来：先 `npm run test:totp`，再 `npm run verify`。

---

## 7. 维护提示（改这个脚本的人看）

- 新增静态检查项：在 `scripts/verify-all.mjs` 里加一个 `checkXxx()`，返回 `{ id, title, kind:'contract', status, detail, items }`，然后 push 进 `main()` 的 contract 段和 `--only` 的 SKIP 兜底列表（两处都要加，否则 `--only=parser` 时表格会缺行）。
- 成功/失败口径：`PASS` / `WARN` / `FAIL` / `TIMEOUT` / `SKIP`，只有 `FAIL` 与 `TIMEOUT` 影响退出码（`summary.fail`）。
- 新增子脚本：往 `SCRIPT_TESTS` 数组加一项 `{ id, title, script, note }`，并把 `id` 加进 `ALL`。
- 别在这里 import `src/*.js`：`src/server.js` / `src/config.js` 顶层有副作用（建目录、写默认配置、起 server）。静态检查必须只用 `fs.readFileSync`。
- 别把 `selftest` / `fp-audit` 串进来：它们要 Chrome，会把 `npm run verify` 从 0.3 秒变成几十秒，并且在没有图形环境的机器上假红。
