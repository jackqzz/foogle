# TOTP 实现说明（对齐 `python -m greg.totp`）

`src/totp.js` 是登录链路里唯一算验证码的地方。它的行为基准不是 RFC 的某一种写法，而是
`C:\Users\11818\Documents\ChatGPT\google-ultra\registration\greg\totp.py`（下称 `greg.totp`）。

---

## 1. 为什么以 greg.totp 为基准

- **密钥来源同源**：本项目的 Google 账号是一批批从 `google-ultra/registration` 那条注册流程跑出来的，
  secret 由那套流程生成、写库、并被那套流程的验证器消费。码对不对的唯一裁判是「Google 那边收不收」，
  而历史上能把码算对的实现就是 `greg.totp`。
- **歧义点已经在那套实现里被决策过**：secret 长度不是 8 的倍数时怎么切位、尾部落不落位，
  `greg.totp` 有明确取舍（见第 2 节）。换一套「更符合 RFC」的写法就会在这类串上产生**不同的密钥**，
  也就是不同的码，等于把一批账号的登录成功率赌在实现细节上。
- **可交叉验证**：`greg.totp` 带 `--json` 的 CLI，Node 侧可以直接拿同一串跑 `describe()` 逐字段对齐，
  不需要真的去登录一次才知道对错。

因此本模块的口号是：**同一串 secret，两边必须给出同一个 key**。码是 key 的函数，key 一致码就一致，
所以 `scripts/test-totp.js` 的断言全部钉在 `keyHex / mode / chars / bits / droppedBits / keylen`
这些**与时间无关**的量上，时间相关的部分只用 RFC 6238 官方向量（固定 T），不硬编码「当前窗口的码」。

## 2. std / lenient 选路规则

`decodeKey(secret)` 先归一化，再按**归一化后**的字符数 `len` 选路：

| 条件 | mode | 解码方式 | 丢位 |
|---|---|---|---|
| `len % 8 === 0` | `std` | RFC 4648 标准解码（8 字符 → 5 字节，整组切） | `droppedBits = 0` |
| `len % 8 !== 0` | `lenient` | 5 bit 一组拼成位流，按 8 bit 切，尾部余位丢弃 | `droppedBits = (len*5) % 8` |

判据只有一条：**长度是不是 8 的倍数**。

- `len % 8 === 0` 时，位流解码与标准解码结果**完全相同**（每 8 个字符刚好 40 bit 切 5 字节，不产生余位），
  所以 Node 侧走的是同一条位流实现，只是标记成 `mode:'std'`、`droppedBits:0`，语义上强调「一位不丢」。
- **std 路径不做 0/1/8/9 纠错**（对齐 python 的 `base64.b32decode`，它只接受 A–Z2–7）。
  所以一个 32 字符但含 `9` 的串会**直接报错**，而不是「纠错后算出一个码」。这条差异是刻意的：
  `greg.totp` 也是这么失败的，两边必须一致。

实测基准（同一密钥 `yiv4jdr4usfoioy43t7cnee5bwjkp4fj`）：

```
chars  : 32 (160 bit, 丢弃 0 bit)
key    : c22bc48e3ca48ae43b1cdcfe26909d0d92a7f0a9 (20 bytes)
mode   : std
```

30 字符的截断串 `yiv4jdr4usfoioy43t7cnee5bwjkp4` 则是 `lenient / droppedBits 6 / keylen 18`，
key 正好是上面 20 字节 key 的前 18 字节。

## 3. 输入形态

`parseSecret()`（`secretFromUri` 是它的别名）负责把各种贴进来的形态归一化成大写 base32：

| 输入 | 处理 | 结果 |
|---|---|---|
| `JBSWY3DPEHPK3PXP` | 去空格/短横、大写 | `JBSWY3DPEHPK3PXP` |
| `YIV4-JDR4-USFO-IOY4-3T7C-NEE5-BWJK-P4FJ` | 去短横 | 32 字符裸串 |
| `otpauth://totp/x?secret=...&issuer=g` | 取 `secret` 查询参数 | 裸串 |
| `https://example.com/#yiv4...` | 取 `#` 之后的部分并 URL 解码 | 裸串 |
| `...&issuer=g` 尾巴 | `&` 之后截掉 | 裸串 |
| 尾部 `=` 填充 | 去掉 | 裸串 |

**`#SECRET` 形态是本次修掉的那条**：旧实现只认 `otpauth://`，遇到 `https://example.com/#yiv4...`
会把整个 URL 当 base32，第一个冒号就抛 `非法 base32 字符: :`。现在 `#` 之后的内容会被单独取出，
与裸串得到同一个 key。

注意几个刻意的细节：

- 归一化阶段**不做** 0/1/8/9 纠错，纠错只发生在解码阶段（与 `greg.totp` 一致）。
- 归一化后为空（`''`、纯空格）会抛 `TOTP secret 为空`；含非 base32 字符会抛 `非法 base32 字符: X`。
  这两种错误消息是给日志和 artifact 用的，别吞掉。

## 4. `0/1/8/9` 纠错与它的风险

历史原因：secret 从网页/邮件/截图里抄，经常把 `O` 抄成 `0`、`I` 抄成 `1`、`B` 抄成 `8`、`G` 抄成 `9`。
`lenient` 路径因此带一张纠错表：

```
0 -> O    1 -> I    8 -> B    9 -> G
```

**风险很实在**：纠错是单向猜测。一个「真的是 `9`」的串会被改成 `G`，于是算出一串**看起来合法但永远不对**的码，
而且页面只会说「验证码错误」，看不出是密钥抄错了。反过来，std 路径又完全不纠错，含 `9` 直接抛错。

所以规矩是：

1. 正常登录**只走** `decodeKey()` 的选路结果，不自己猜。
2. 页面报「验证码错误」时，用 `candidates()` 拿全部候选，**换一个变体重试一次**（见第 5 节）。
3. `candidates()` 的返回形如 `{ std: '492870 (keylen=20)', lenient: '... (keylen=18)', pad4: ..., prepend0: ... }`；
   `std` 只在长度是 8 的倍数时出现，非法字符时会出现一个 `lenient_err` 键记录失败原因。
   `prepend0` 这个名字是历史遗留（实际是在左侧补一个字符 `A` 再按位流解），保留是为了和 python 侧的输出逐键对齐。

一句话：**纠错能救抄错的密钥，也能把对的密钥改错，所以必须有 `candidates()` 兜底，而不是盲信纠错。**

## 5. 登录里的 2FA 自动填写

代码位置：`src/google/login.js` → `autoTotp(page, account)`，由 `loginGoogle()` 的结果轮询在
检测到验证码输入框（`SEL.totpInput`）时调用一次（`otpTried` 去重）。

流程：

1. `account.totp` 为空 → 直接返回 `{ ok:false, reason:'账号没有配置 TOTP 密钥' }`（行为与改造前一致）。
2. `secretFromUri(raw)` 归一化，`describe(secret)` 选路并取指纹。解析失败返回
   `{ ok:false, reason:'TOTP 密钥无法解析: ...' }`，不再把异常抛进登录主循环。
3. 窗口太窄（`totpRemaining() < 6`）就先等下一个窗口，等完重新 `describe()` 取码。
4. 打一行诊断日志（**只打码的前 2 位，绝不打印完整码或密钥**）：
   ```
   TOTP mode=std keylen=20 剩余 18s 码=14****
   ```
5. `fillFirst(SEL.totpInput)` 逐字符键入 → `clickFirst(SEL.totpNext)` 提交。
6. `totpVerdict()` 轮询页面（最长 9s）给出三种判定：
   - `rejected`：页面文案命中「验证码错误 / 验证码无效 / Incorrect code / Invalid code …」；
   - `accepted`：输入框消失，或已经跳到 `myaccount.google.com`；
   - `unknown`：看不出（按成功处理，交回登录主循环继续判状态）。
7. 只有 `rejected` 才重试：`pickTotpVariant()` 从 `candidates()` 里挑一个**没试过、且码与刚被拒的不相同**的变体，
   优先级 `lenient → prepend0 → pad4 → pad6 → pad3 → pad1 → std`，**最多重试 1 次**，日志写清用了哪个：
   ```
   TOTP 被页面拒绝，重试变体=lenient（keylen=18 码=35****）
   ```
8. 重试后仍然 `rejected`（或压根没有别的变体可换）→ 落盘排查记录，返回
   `{ ok:false, reason:'TOTP 验证码被页面拒绝', tried:[...] }`。

### 落盘内容

路径：`data/artifacts/<email>/totp-<YYYYMMDD-HHmmss>.json`（目录规则与截图/DOM 快照一致）。

```json
{
  "at": "2026-12-01T13:20:11.482Z",
  "mode": "std",
  "keyHex": "c22bc48e3ca48ae43b1cdcfe26909d0d92a7f0a9",
  "keylen": 20,
  "chars": 32,
  "bits": 160,
  "droppedBits": 0,
  "remain": 12,
  "firstRemain": 27,
  "tried": ["std", "lenient"],
  "codePrefix": "14",
  "verdict": "rejected",
  "urlPath": "/challenge/totp"
}
```

**不含 secret 明文，也不含完整码**（只有 `codePrefix` 两位）。`keyHex` 是 key 的十六进制指纹，
足以判断「密钥抄错了没有」（和 `greg.totp` 的 `key_hex` 一比就知道），但单独拿到它并不能直接算码以外的东西。

排查读法：

- `tried` 里所有变体都被拒 + `keyHex` 与预期不一致 → **密钥抄错了**；
- `keyHex` 与预期一致但全被拒 → **页面改版**（选择器/文案/提交按钮变了），或者账号端已被要求别的验证方式；
- `mode` 是 `lenient` → 这条 secret 本身不是标准产物，值得回源头核对长度。

## 6. 复验命令

离线自检（不联网、不开浏览器）：

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga
node scripts/test-totp.js
```

预期末行 `通过 36/36`。

与 python 逐字段比对（同一窗口内比 `code`，`remain` 小于 6 就等下一窗口再比）：

```powershell
$reg='C:\Users\11818\Documents\ChatGPT\google-ultra\registration'; Push-Location $reg; $j = & python -m greg.totp yiv4jdr4usfoioy43t7cnee5bwjkp4fj --json 2>&1; Pop-Location; $j | Select-String '^\s*\{'
```

Node 侧同一密钥：

```powershell
node --input-type=module -e "const t=await import('file:///C:/Users/11818/Documents/ChatGPT/gugugaga/src/totp.js');console.log(JSON.stringify(t.describe('yiv4jdr4usfoioy43t7cnee5bwjkp4fj')))"
```

两边应当给出同样的 `key_hex`/`keyHex`、`mode`，以及同一窗口内相同的 `code`。
字段名映射：python 用 snake_case（`key_hex`、`dropped_bits`），Node 用 camelCase（`keyHex`、`droppedBits`），
其余 `chars`、`bits`、`keylen`、`mode`、`code`、`remain` 同名同义。

顺带确认没碰坏别的解析逻辑：

```powershell
node scripts/test-parser.js
```

这个文件由「导入解析」那条线在持续加用例（条数会变），看两点即可：
`=== TOTP ===` 与 `=== 2FA 真实密钥形态 ===` 两节应全绿；`store.js` 侧的失败与 TOTP 无关。
