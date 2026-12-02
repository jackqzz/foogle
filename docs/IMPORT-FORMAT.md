# 导入格式规范（v2）

这份文档回答一个问题：**粘进去的那坨文本，到底会被解析成什么。**

它描述的是 `src/store.js` 里**已经实现**的行为（`splitTokens` / `extractKeyValues` / `parseLineDetailed` / `parseImportText` / `importAccounts`），不是设想。文中每一条「实测」都是用 `node` 直接调这些导出函数跑出来的，不是读代码猜的。

> **核对基线**：`src/store.js`（2026-12-01 21:12，`DB_VERSION = 2`）、`src/server.js`（21:05）。
> 标记约定：**✅ 支持** · **⚠️ 能用但有前提** · **🚫 会被解析坏**（不报错，但字段是错的——比报错更危险）。

---

## 0. 一句话总结

**邮箱是锚点，键值是显式声明，形状（base32 / `scheme://` / `host:port`）是自动识别，位置只决定「谁是密码、谁是备用码、谁是备注」。**

解析一条行的顺序，跟代码里的顺序一致：

```
原文 ─┬─ 段头？      [a@x] / === a@x === / #master a@x   → 一条 master 记录
      ├─ 注释/空行？  # // 空行 / # end                    → 跳过
      ├─ 摘键值       password= / 密码= / parent= …        → 直接落字段（最高优先级）
      ├─ 探分隔符     ---- — – = tab | ｜ ; ； , ， 、 :: : 双空格
      ├─ 拆 token     每个 token 先 dequote，再查空占位表
      ├─ 认形状       邮箱 → 2FA → 代理，各取第一个命中的
      └─ 剩下的按位置 password → recovery → label（多个拼一起）
```

---

## 1. 总则

| 规则 | 说明 |
|---|---|
| 一行一个账号 | 换行（`\n` / `\r\n`）是唯一记录分隔符；没有续行、没有多行值 |
| 整行注释 | `#` 或 `//` 开头（`trim` 之后判断，缩进后写 `#` 也算） |
| 段头 | `[a@x.com]`、`=== a@x.com ===`、`#master a@x.com` 三种写法，开一个「段」；显式 `role=master` 的行同样开段 |
| 段结束 | `# end` 或 `[end]`：显式关闭当前段（不开新段头时，段会一直生效——见 §5.1） |
| 字段顺序无关 | 只有邮箱必须能被认出来，其余靠形状/键值 |
| 分隔符长度随意 | `--` 与 `------` 等价（正则 `-{2,}`） |
| **行尾 `#` 不是注释** 🚫 | `a@x.com----pw    # 密码` 实测 `password = "pw    # 密码"`，注释会算进最后一个字段 |
| 大小写 | 邮箱落库前统一 `toLowerCase()`；2FA 密钥**保留原样**（base32 大小写都认，`normalizeTotpValue` 只去 `-`/空格） |
| 空白 | 每个 token 先 `trim`；缩进本身有意义（决定深度），见 §5.2 |

---

## 2. 分隔符兼容表

实现：`SEPARATORS` 表 + `detectSeparator()`，**取「在行内出现位置最靠前」的那一类**；位置相同再按 `prio`（`----`/`—`/`–`/`=` 为 1，`\t` 2，`|` 3，`;` 4，`,` 5，`、` 6，`::` 7，`:` 8，双空格 9）。命中后**一次性**切完，其它分隔符原样留在字段里。

| 分隔符 | 状态 | 正确示例（实测 token） |
|---|---|---|
| `--` `---` `----` `-----` `------` | ✅ | `a@gmail.com-----pw` → `['a@gmail.com','pw']` |
| `—`（em dash） | ✅ | `a@gmail.com—pw` → `['a@gmail.com','pw']` |
| `–`（en dash） | ✅ | `a@gmail.com–pw` → `['a@gmail.com','pw']` |
| `==` / ` = `（两侧有空白或 ≥2 个） | ✅ | `a@gmail.com==pw`、`a@gmail.com = pw` |
| 单个 `=` 且两侧无空白 | ⚠️ | `a@gmail.com=pw` → **不拆**，整行一个 token |
| `\t` | ✅ | `a@gmail.com\tpw` |
| `\|`（半角） | ✅ | `a@gmail.com\|pw` |
| `｜`（全角） | ✅ | `a@gmail.com｜pw` |
| `;`（半角） | ✅ | `a@gmail.com;pw` |
| `；`（全角） | ✅ | `a@gmail.com；pw` |
| `,`（半角） | ✅ | `a@gmail.com,pw` |
| `，`（全角） | ✅ | `a@gmail.com，pw` |
| `、` | ✅ | `a@gmail.com、pw` |
| `::` | ✅ | `a@gmail.com::pw`（优先于单 `:` 命中） |
| `:`（单） | ⚠️ | `a@gmail.com:pw` 可用，但会切坏 URL/otpauth，见 §2.2 |
| 2 个以上连续空格 | ✅ | `a@gmail.com  pw` |

### 2.1 混用：以**最先出现**的那一类为准

| 输入 | 命中 | tokens | 说明 |
|---|---|---|---|
| `a----b\|c` | `----`（idx 1） | `['a','b\|c']` | 竖线留在密码里 |
| `a\|b\tc` | `\|`（idx 1） | `['a','b\tc']` | 制表符留在字段里 |
| `a,b:c` | `,`（idx 1） | `['a','b:c']` | |
| `a;b,c` | `;`（idx 1） | `['a','b,c']` | |

**实用结论：一份文件只用一个分隔符。** 混用时「留字段里的那个分隔符」几乎必然让字段变成垃圾。

### 2.2 单 `:` 的两个坑（都能用 `|` 绕开）

1. **切坏 scheme**：`a@gmail.com:pw:socks5://u:p@1.1.1.1:1080` → `socks5://…` 会在 `socks5` 后被切开。
2. **切坏 otpauth**：`a@gmail.com:pw:otpauth://totp/x?secret=…` → 实测 `totp=''`、`recovery='otpauth'`。
   → **2FA 用 `otpauth://` 形态时，分隔符必须换成 `|` / `;` / `,` / `----`。**

### 2.3 两种被「保护」的字段（先说清，否则会以为解析器坏了）

拆分前有 `maskSpans()` 做两层遮罩，先换成占位符再切，最后还原：

| 保护对象 | 例子 | 效果 |
|---|---|---|
| 每 4 位分组的 base32 密钥 | `JBSW-Y3DP-EHPK-3PXP` | ✅ 不会被 `-` 切碎，落库为 `JBSWY3DPEHPK3PXP` |
| `scheme://` URL | `socks5://u:p@1.1.1.1:1080` | ✅ URL 里的 `:` `/` 不参与拆分 |

⚠️ **但 URL 遮罩的正则会「往前多吃」**：scheme 字符集允许 `.` 和 `-`，所以当前面紧邻 `----` 时，遮罩会从邮箱中间开始吃：

```
a@gmail.com----pw----socks5://u:p@1.1.1.1:1080
实测 → email="a@gmail.com----pw----socks5"  password=整行   （整行只剩一个 token）
a@gmail.com|pw|socks5://u:p@1.1.1.1:1080
实测 → email/password/proxy 全对 ✅
```

**规则：代理是 `scheme://` 形态时，代理前面不要用 `----`/`—`/`–`，用 `|` 或制表符。**

---

## 3. 空占位表

实现：`NOISE` 集合 + `normalizeToken()`（先 `dequote` 去引号，再比对，大小写不敏感）。命中即返回 `''`，该 token **被丢弃，不占位置**。

| 等价于空 | 备注 |
|---|---|
| `null` `nil` `none` `na` `n/a` `undefined` | 大小写均可 |
| `-` `--` `---` `—` `–` | 注意：`-` 也是「分隔符」的一部分，只有「整个 token 恰好是它」才算空 |
| `''` `""` ``` `` ``` `'` `"` | 先去引号，再判定 |
| `无` `空` `未知` `(空)` `（空）` `【空】` | 中文占位 |
| `/` `\` `none.` | 手滑产物 |
| 真空 token | `----pw----` 这种连续分隔符产生的空段 |

另外，**裸字段名**也会被吞（`BARE_KEYS`）：`email` `mail` `账号` `帐号` `邮箱` `totp` `2fa` `otp` `secret` `密钥` `proxy` `代理` `ip` `recovery` `辅助邮箱` `label` `备注` `tag` `标签` `role` `角色` `parent` `母号`——用来容忍从表格里复制出来的表头行。

### 3.1 `邮箱-----密码---null--2fa` 的解析结果

| 列 | 值 | 说明 |
|---|---|---|
| `email` | `master@gmail.com` | 锚点 |
| `password` | `密码` | `null` 被当空丢弃，**不占位** |
| `totp` | `JBSWY3DPEHPK3PXP` | 形状命中 base32 |
| `proxy` / `recovery` / `label` | 空 | 没有更多有效字段 |

实测三种分隔符结果完全一致：

```
master@gmail.com-----密码---null--JBSWY3DPEHPK3PXP   ✅（5 个 + 3 个连字符）
master@gmail.com----密码----null----JBSWY3DPEHPK3PXP ✅（4 个，等长）
master@gmail.com|密码|null|JBSWY3DPEHPK3PXP          ✅（竖线）
→ 三者都是 { password: "密码", totp: "JBSWY3DPEHPK3PXP" }
```

### 3.2 空密码

只有邮箱的行是**合法记录**：`solo@x.com` → `{email, password:''}`。它会正常入库，但导入结果里带一条 `empty_password` 警告（见 §6）。

---

## 4. 键值写法

实现：`extractKeyValues()`——在整行里扫 `key=value` / `key:value`，命中片段**从行里摘掉**，剩下的再走分隔符拆分。所以 `密码=pw 2fa=...` 这种「用单个空格混排」的行也能正确拆。

### 4.1 别名全表（`KV_MAP`，大小写不敏感）

| 目标字段 | 别名 |
|---|---|
| `email` | `email` `mail` `e-mail` `账号` `帐号` `邮箱` `用户名` `user` |
| `password` | `password` `passwd` `pass` `pwd` `密码` `口令` |
| `totp` | `totp` `2fa` `2-fa` `otp` `secret` `密钥` `二次验证` |
| `proxy` | `proxy` `proxyurl` `代理` `ip` |
| `recovery` | `recovery` `recover` `backup` `辅助邮箱` `恢复邮箱` |
| `label` | `label` `tag` `note` `备注` `标签` `标记` |
| `role` | `role` `角色` `身份` |
| `parentEmail` | `parent` `master` `parentemail` `母号` `父` `上级` `主号` |

`role` 的值会被 `normRole()` 归一，中英都认：

| 归一结果 | 认的写法 |
|---|---|
| `master` | `master` `母` `母号` `主` `主号` `owner` `admin` `家长` |
| `child` | `child` `子` `子号` `成员` `member` `sub` `附属` |
| `standalone` | `standalone` `独立` `独立号` `单独` `single` `solo` `个体` `散号` |

### 4.2 三条硬约束（不是风格问题，是能不能认出来的问题）

1. **键名只能由字母/数字/汉字/下划线/连字符组成，长度 ≤24。** 正则是 `[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,23}`，**允许数字开头**，所以 `2fa=` `2-fa=` `2FA=` 都实测可用（早期版本不认数字开头，已修）。
2. **键名之前必须是行首，或 `空格 | ｜ ; ； , ， 、 : \t` 之一。** `-` 不在这个集合里，所以 **`----role=child` 不认**（会整串落到 `label`）。
3. **`key:value` 只认半角 `:`。** `密码：pw`（全角冒号）不认，整行会被当邮箱 → `no_email`。

### 4.3 中英混排示例

```text
child.a1@gmail.com 密码=pw1 二次验证=JBSWY3DPEHPK3PXP 代理=socks5://u:p@1.1.1.1:1080 备注=A组1号
child.a2@gmail.com role=child parent=master.a@gmail.com password=pw2 totp=GEZDGNBVGY3TQOJQ
master.a@gmail.com|pwd=pw0|role=master
child.a3@gmail.com 角色=子号 母号=master.a@gmail.com 密码=pw3
```

解析结果（实测）：

```json
[
  { "email": "child.a1@gmail.com", "password": "pw1", "totp": "JBSWY3DPEHPK3PXP",
    "proxy": "socks5://u:p@1.1.1.1:1080", "label": "A组1号" },
  { "email": "child.a2@gmail.com", "password": "pw2", "totp": "GEZDGNBVGY3TQOJQ",
    "role": "child", "parentEmail": "master.a@gmail.com" },
  { "email": "master.a@gmail.com", "password": "pw0", "role": "master" },
  { "email": "child.a3@gmail.com", "password": "pw3", "role": "child", "parentEmail": "master.a@gmail.com" }
]
```

---

## 5. 母子关系的四种写法

四种写法**可以混用**，解析后统一成 `role` + `parentEmail`；`parentId` 在写库时由 `idForEmail(parentEmail)` 派生。

### 5.1 段头式

```text
[master.a@gmail.com]
  child.a1@gmail.com----pw1----JBSWY3DPEHPK3PXP
  child.a2@gmail.com----pw2--------1.2.3.4:8080
# end

master.b@gmail.com|pw3|GEZDGNBVGY3TQOJQ
  child.b1@gmail.com|pw4|JBSWY3DPEHPK3PXP
```

解析后：

```json
{
  "masters": ["master.a@gmail.com", "master.b@gmail.com"],
  "children": {
    "master.a@gmail.com": ["child.a1@gmail.com", "child.a2@gmail.com"],
    "master.b@gmail.com": ["child.b1@gmail.com"]
  },
  "standalone": []
}
```

**作用域规则（必须记住，否则会静默挂错父号）：**

1. **开段**：段头（`[x]` / `=== x ===` / `#master x`）**或**一条显式 `role=master` 的行，都会把 `section` 设成自己；
2. **段内一切非显式声明的行都是它的子号**——包括**不缩进**的行。实测：`master.a@gmail.com role=master` 下一行写 `solo.e@gmail.com----pw11`，会被判成 `child` 且 `parent=master.a@gmail.com`；
3. 取父顺序：`parent=` 显式值 → `section` → `lastTop`（上一个非子号记录，并把它升级成 `master`）；
4. **关段只认三种**：下一个段头、`# end` / `[end]`、或该行显式 `role=standalone`。没有 `# end` 就直接写独立号，是最常见的踩坑姿势。

```text
master.a@gmail.com role=master password=pw0
solo.e@gmail.com----pw11          ← 实测 role=child, parent=master.a@gmail.com
# end
solo.f@gmail.com----pw12          ← 实测 role=standalone
```

段头本身是一条**母号记录**，没有密码位——所以它会带一条 `empty_password` 警告（见 §6）。要密码就把它写成普通行：`master.b@gmail.com|pw3|…`（后面紧跟缩进子号时，它会被自动升级成 `master`）。

### 5.2 缩进 / 树形符

```text
master.c@gmail.com|pw5|socks5://u:p@1.1.1.1:1080
    child.c1@gmail.com----pw6----1.2.3.4:9000:usr:pwd
	child.c2@gmail.com	pw7	JBSW-Y3DP-EHPK-3PXP
└─ child.c3@gmail.com----pw8
```

认的深度信号（`stripIndent()`，实测全部 `depth=1`）：

| 写法 | 深度 | 备注 |
|---|---|---|
| 2 个空格 | 1 | 每 2 空格算一层 |
| 1 个 `\t` | 1 | 每 tab 算一层 |
| `└─ ` `├─ ` `│ ` | 1 | 树形符**后面必须有空白** |
| `- ` `+ ` `> ` | 1 | 同理 |
| `-a@x.com`（无空格） | 0 | 🚫 前缀粘进邮箱：`email = "-a@gmail.com"` |

缩进行默认 `role='child'`；没有任何父可挂时进 `errors` 的 `orphan_child`。

解析后：

```json
{
  "masters": ["master.c@gmail.com"],
  "children": {
    "master.c@gmail.com": ["child.c1@gmail.com", "child.c2@gmail.com", "child.c3@gmail.com"]
  },
  "note": "child.c2 的 2FA 是分组写法 JBSW-Y3DP-EHPK-3PXP，落库时还原成 JBSWY3DPEHPK3PXP"
}
```

### 5.3 行内 `role=` / `parent=`

不依赖缩进和段头，最抗重排：

```text
child.d1@gmail.com role=child parent=master.a@gmail.com password=pw9
child.d2@gmail.com 角色=子号 母号=master.a@gmail.com 密码=pw10
master.a@gmail.com role=master password=pw0
# end
solo.e@gmail.com----pw11
```

解析后（`# end` 不能省：省了 `solo.e` 会变成 `master.a` 的子号，见 §5.1）：

```json
[
  { "email": "child.d1@gmail.com", "password": "pw9",  "role": "child",      "parentEmail": "master.a@gmail.com" },
  { "email": "child.d2@gmail.com", "password": "pw10", "role": "child",      "parentEmail": "master.a@gmail.com" },
  { "email": "master.a@gmail.com", "password": "pw0",  "role": "master",     "parentEmail": "" },
  { "email": "solo.e@gmail.com",   "password": "pw11", "role": "standalone", "parentEmail": "" }
]
```

**母号不存在时会自动补建**：`parent=` 写了一个合法邮箱，但文件里没有这条记录 → `importAccounts` 自动建一条只有邮箱的母号记录（`role='master'`，`capacity` 取默认 5），并计入 `groups`。所以你不需要为了挂子号而先导入母号。

### 5.4 JSON 三形态

整段文本以 `[` 或 `{` 开头时走 JSON 分支（不是逐行）。

**(a) 显式分组 `{masters:[…]}`（推荐）**

```json
{
  "masters": [
    {
      "email": "master.a@gmail.com", "password": "pw0",
      "children": [
        { "email": "child.a1@gmail.com", "password": "pw1", "totp": "JBSWY3DPEHPK3PXP" },
        { "email": "child.a2@gmail.com", "password": "pw2", "proxy": "1.2.3.4:8080" }
      ]
    }
  ],
  "accounts": [ { "email": "solo.e@gmail.com", "password": "pw11" } ]
}
```

`masters[]` 里的母号强制 `role='master'`，`children[]` 强制 `role='child'` 且 `parentEmail` 继承母号邮箱；顶层 `accounts[]` 按普通记录处理（可选）。

**(b) 扁平数组 / 扁平对象 + `role`/`parent`**

```json
[
  { "email": "master.b@gmail.com", "password": "pw3", "role": "master" },
  { "email": "child.b1@gmail.com", "password": "pw4", "role": "child", "parent": "master.b@gmail.com" },
  { "email": "child.b2@gmail.com", "password": "pw5", "parentEmail": "master.b@gmail.com" }
]
```

也接受 `{ "accounts": [ … ] }` 包一层，或单个对象（一个账号）。

**(c) 老扁平数组（v1 格式，照旧能用）**

```json
[{ "email": "x@gmail.com", "password": "pw", "totp": "JBSWY3DPEHPK3PXP", "proxy": "http://u:p@1.2.3.4:8080" }]
```

JSON 字段别名（`JSON_ALIASES`，大小写不敏感）：`email|mail|user|username|账号|帐号|邮箱`、`password|pass|passwd|pwd|密码`、`totp|secret|twofa|2fa|otp|密钥`、`proxy|proxyurl|proxyUrl|代理|ip`、`recovery|recover|backup|辅助邮箱`、`label|note|备注|tag`、`role|角色`、`parent|parentemail|parentEmail|master|masterEmail|母号|父`、`children|child|subs|members|子号`、`group|groupKey|groupkey|分组|标签组`。

---

## 6. 冲突与告警对照表

四个桶（`importAccounts` 返回值）：`errors[]` **不入库**；`conflicts[]` **不入库**（需人工决策）；`warnings[]` 已入库；`groups[]` 是组摘要。

### 6.1 `errors[]`

| code | 触发条件 | 修法 |
|---|---|---|
| `no_email` | 整行找不到合法邮箱（如 `----orphan-no-email----pw`） | 补邮箱或删行 |
| `bad_json` | 整段以 `[`/`{` 开头但 `JSON.parse` 失败 | 修 JSON（注意别把多行文本混进 JSON） |
| `bad_role` | `role=` 的值归一后为空（`role=owner2`） | 改成 §4.1 的合法写法 |
| `orphan_child` | 缩进行找不到父（既无 `parent=`，也无段头/上一行） | 加段头或补 `parent=` |
| `cycle` | 自挂自己，或父链成环 | 断开一条边 |
| `unknown_parent` | `parent=` 的值**不是合法邮箱**（`parent=masterA`） | 写完整邮箱 |
| `parent_is_child` | 父号本身也是子号（`A→B→C` 里把 B 当父） | 只允许「子→母」一层 |

### 6.2 `conflicts[]`（写库阶段的冲突，来自 `importAccounts`）

| `reason` | 触发条件 | 修法 |
|---|---|---|
| `already_child` | 库里这个号已经挂在**另一个**母号下，本次又给了不同父 | 先从原母号 `release`，再导入 |
| `has_children` | 这个号名下已经有子号，本次却要把它变成别人的子号 | 先 `release` 它的子号 |

冲突时**不改库**（该条 `action='conflict'`，`conflicts[]` 里带 `existingParent`）。

### 6.3 `warnings[]`（已入库，但有风险）

| code | 触发条件 | 修法 |
|---|---|---|
| `empty_password` | 账号没有密码（只有邮箱、或段头母号） | 补密码 / `PATCH /api/accounts/:id` |
| `duplicate_child` | 同一邮箱在文件里出现多次且涉及子号 → 字段合并 | 删重复行 |
| `over_capacity` | 某母号名下子号数 > `capacity`（默认 5） | 拆成两个母号，或先 `release` |
| `unknown_parent` | 与 errors 同条同时记一条（便于前端统一提示） | 同上 |

实测：一个 `unknown_parent` 会**同时**进 `errors` 和 `warnings`（前者拦下该行，后者给前端统一展示），所以不要把两个桶的长度相加当「问题总数」。

`over_capacity` 是**软告警**：导入照收，只在 `groups[].overCapacity` 与 `warnings[]` 标记。但运行期过继子号（`POST /api/accounts/:id/adopt`）是**硬 409**——导入允许「先堆着」，`adopt` 不允许撑破模型。

### 6.4 三条容易踩的边界

1. **合法但不存在的母号不是错误**：`parent=ghost.master@gmail.com` → 自动补建母号，进 `groups`。只有「parent 不是邮箱」才报 `unknown_parent`。
2. **`----role=child` 不会报错**：键值没被识别（§4.2 第 2 条），整串落到 `label`，于是该行变成独立号——静默，不报错。
3. **`-{2,}` 都可以当分隔符**，所以「连字符密码」会被切碎：`pw--01` 这种密码请用 `|` 或键值 `password=`。

---

## 7. 接口

### 7.1 `POST /api/accounts/import`

```jsonc
{
  "text": "…多行文本 或 JSON…",     // 必填
  "defaults": { "proxy": "socks5://u:p@1.1.1.1:1080" },  // 可选：只补空字段
  "dryRun": true                     // 可选：只算不写
}
```

**`dryRun` 语义（✅ 已实现，实测不落盘）**：完整跑「解析 → 校验 → 冲突判定 → 组构建 → 容量核算」，**不写 `data/db.json`、不动 `version/seq`**，返回值与真实导入同形，`dryRun:true`。
`server.js` 侧还有一层兜底：若 `store.js` 不认 `dryRun` 且真的写了库，会补一条 `warnings[] {code:'dry_run_unsupported'}`——当前 `store.js` 已实现，不会触发。

**返回字段：**

| 字段 | 类型 | 含义 |
|---|---|---|
| `ok` | bool | 请求被受理（解析失败也是 `true`，看桶） |
| `added` | number | 新增账号数（含自动补建的母号） |
| `updated` | number | 已有账号补了空字段 / 关系变更 |
| `skipped` | number | 无变化的已有账号 |
| `dryRun` | bool | 本次是否只预览 |
| `errors[]` | `{line, raw, reason, message?}` | 行级失败（§6.1） |
| `conflicts[]` | `{line, email, reason, existingParent}` | 写库冲突（§6.2） |
| `warnings[]` | `{line, email, code, message}` | 已入库的风险（§6.3） |
| `groups[]` | `{master:{email,id,isNew}, children:[…], slots:{used,capacity,free}, overCapacity}` | 识别出的母子组 |
| `items[]` | `{line, email, role, parentEmail, action}` | 逐条结果，`action ∈ added/updated/skipped/error/conflict` |

重复导入同一份文本是**幂等**的：第二次 `added 0 / updated 0 / skipped N`（只补空字段，不覆盖已有密码/2FA/代理/关系）。

### 7.2 `GET /api/accounts?tree=1`

```jsonc
{
  "ok": true,
  "tree": [
    {
      "id": "…", "email": "master.b@gmail.com", "role": "master",
      "parentId": "", "parentEmail": "", "capacity": 5, "inviteState": "none", "groupKey": "m:…",
      "slots": { "used": 6, "capacity": 5, "free": 0, "overCapacity": true },
      "children": [ { "email": "child.b1@gmail.com", "role": "child", "parentId": "…",
                      "parentEmail": "master.b@gmail.com", "inviteState": "none", "groupKey": "m:…" } ]
    }
  ],
  "standalone": [ /* 没有母号的号；父号被删掉的子号也落这里 */ ],
  "stats": { "total": 16, "masters": 3, "children": 11, "standalone": 2, "overCapacity": 1 },
  "runtime": {}, "jobs": []
}
```

不变式：`children[]` 只含 `parentId === 母号.id` 的账号（按 `createdAt` 升序）；`slots` 只挂母号；过滤（`status`/`q`）同时作用于母号与子号；不传 `tree` 时响应与 v1 一致（`{accounts, stats, runtime, jobs}`）。

配套三条（模型约束的实际强制点，见 [ACCOUNT-MODEL.md §4](ACCOUNT-MODEL.md#4-约束与边界)）：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/accounts/:id/children` | `{master, children[], slots}` |
| `POST` | `/api/accounts/:id/adopt` `{childIds}` | 挂载子号（原子）；409 `target_is_master` / `cycle` / `already_has_parent` / 容量不足 |
| `POST` | `/api/accounts/:id/release` `{childIds}` | 解除归属 → `standalone`；不归本母号的进 `ignored[]` |

---

## 8. 30 秒上手

### 三条等价写法

```powershell
# 1) CLI：读文件（最省事）
node scripts/cli.js import samples/accounts.tree.example.txt

# 2) HTTP + 预览：先 dryRun 看 errors/warnings/groups，再真导
$body = @{ text = (Get-Content -Raw samples\accounts.tree.example.txt); dryRun = $true } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/api/accounts/import `
  -ContentType 'application/json; charset=utf-8' -Body $body

# 3) curl（Git Bash / WSL）
curl -sS -X POST http://127.0.0.1:8787/api/accounts/import \
  -H 'content-type: application/json' \
  --data-binary @<(jq -Rn --rawfile t samples/accounts.tree.example.txt '{text:$t,dryRun:true}')
```

三条走同一个 `importAccounts`，口径完全一致；区别只在于 CLI 没有 `dryRun` 开关（`scripts/cli.js import` 直接真导）。

### 面板里的两步

1. **粘贴 → 点「导入」**：结果行 `#import-preview` 显示 `新增 x · 更新 y · 跳过 z`（`public/app.js` 目前只发一次 POST，没有预览按钮）。
2. **确认落库**：看列表/树（`GET /api/accounts?tree=1`）核对母号槽位与 `errors/warnings`。

⏳ 面板侧的「预览 → 确认」两步按钮还没做；在那之前，预览就走上面第 2/3 条带 `dryRun:true`。

### 最小可用三行

```text
master@gmail.com-----密码---null--JBSWY3DPEHPK3PXP
solo.b@gmail.com|密码2|socks5://u:p@1.2.3.4:1080
solo.c@gmail.com:密码3
```

覆盖 `-----`（不等长连字符）/ `|` / `:` 三种分隔符 + 一个空占位词，**全部解析正确**。
