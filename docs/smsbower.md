# SMSBower 接码对接

文档来源：<https://smsbower.app/cn/api?page=client>
端点：`https://smsbower.page/stubs/handler_api.php`（GET / POST 均可，参数同名）

两段式设计：

| 文件 | 职责 | 可离线测 |
|---|---|---|
| `src/google/smsbower.js` | 只跟接码平台说话（纯 HTTP） | 是（`selftest:sms` 23 项） |
| `src/google/sms-verify.js` | 只跟 Google 页面说话（选择器） | 是（`selftest:sms:e2e` 6 项） |

---

## 1. API 对照

| 文档动作 | 参数 | 返回 | 封装方法 |
|---|---|---|---|
| `getBalance` | — | `ACCESS_BALANCE:<余额>` | `balance()` → number |
| `getNumber` | `service` `country` `maxPrice` `minPrice` `providerIds` `exceptProviderIds` `phoneException` | `ACCESS_NUMBER:<激活ID>:<号码>` | `getNumber()` → `{id, phone}` |
| `getStatus` | `id` | `STATUS_WAIT_CODE` / `STATUS_WAIT_RETRY:<上一码>` / `STATUS_CANCEL` / `STATUS_OK:<码>` | `getStatus()` → `{state, code?, lastCode?}` |
| `setStatus` | `id` `status` | `ACCESS_READY` / `ACCESS_RETRY_GET` / `ACCESS_ACTIVATION` / `ACCESS_CANCEL` | `ready_() / retry() / complete() / cancel()` |
| `getPrices` | `service` `country` | JSON `{国家:{服务:{cost,count}}}` | `prices()` |
| `getServicesList` | — | JSON `{status,services:[{code,name}]}` | `services()` |

`status` 语义：`1` 号码就绪（短信开始发）、`3` 再要一条、`6` 完成激活、`8` 取消并退款（2 分钟内可能被 `EARLY_CANCEL_DENIED` 拒）。

错误码统一归到 `SmsError.code`：`BAD_KEY` / `BAD_ACTION` / `BAD_SERVICE` / `BAD_STATUS` / `NO_ACTIVATION` / `NO_NUMBERS` / `NO_BALANCE` / `EARLY_CANCEL_DENIED` / `NO_KEY`（本地未配置）。

---

## 2. 配置

`config/settings.json`：

```json
{
  "sms": {
    "enabled": true,
    "apiKey": "你的 API KEY",
    "service": "go",
    "country": 3,
    "maxPrice": 0.5,
    "codeTimeoutMs": 600000,
    "maxNumbers": 2,
    "pollIntervalMs": 5000,
    "autoCancelOnFail": true,
    "fillNumberAttempts": 2
  }
}
```

### 国家列表（自带 202 个，离线可用）

`src/google/sms-countries-seed.json` 是**从官方文档 https://smsbower.app/cn/api?page=client 的「国家列表」直接抓下来的**，
202 条，id 与名称一一对应。校验点：`0=俄罗斯联邦`、`3=中国`、`14=香港`、`55=台湾`、`187=美国`。

三层取值顺序（`src/google/sms-catalog.js`）：

```
1. data/sms-countries.json   ← 平台拉取结果，24h 有效
2. 平台实时拉取              ← getCountries 优先，失败回退 getPrices
3. 内置种子表                ← 没配 key / 平台挂了也能选
```

面板里：「国家」下拉直接选，底部显示 `国家 202 个 · seed · 时间`。
填了 Key 之后点「刷新国家」会用**表单里当前的 key**（不用先保存）拉真实列表 + 价格 + 库存，拉到就覆盖种子表。

- `apiKey` 也可以走环境变量 `SMSBOWER_API_KEY`，优先级：构造参数 > 环境变量 > config。
- `service`：Google 在 SMSBower 的代码通常是 `go`，用 `getServicesList` 可查证。
- `country`：SMSBower 的取号国家码（数字）。**必须和 Google 账号所在国一致**，否则号码填进去会被判「无法用于验证」。
- `enabled`：总开关，默认 `false`。关闭时二维码降级成功后不会自动接码，仍停在短信页等人。

---

## 3. 闭环

```
二维码降级成功（sms_required）
   └─ config.sms.enabled = true
        ├─ getNumber                     取号（记录 createdAt）
        ├─ detectSmsStep → phone|code|method
        ├─ chooseSmsMethod（若停在选方式页）
        ├─ 填号 + 提交（号码自带国家码，页面直接填 +<号码>）
        │    └─ 「该电话号码无法用于验证」→ 退款排队 + 换号重试
        ├─ setStatus(1)                  通知平台短信开跑
        ├─ waitCode 轮询（默认最长 10 分钟）STATUS_WAIT_CODE → STATUS_OK:<码>
        ├─ 填码 + 提交（兼容 6 格单输入）
        ├─ 「验证码错误」→ 抛错
        └─ setStatus(6) 完成
   任意失败 → 换号重试（默认 2 个号）
   全部失败 → 每个号都进入退款流程
```

### 3.1 资金安全：2 分钟取消窗口

平台硬规则：**取号后 2 分钟内取消会被 `EARLY_CANCEL_DENIED` 拒掉，且不退款**。
所以失败时**不能**直接 `setStatus(8)`：

```js
cancelRespectingWindow(id, { createdAt, minAgeMs })
  ├─ 已过窗口 → 立刻 setStatus(8)
  └─ 未过窗口 → 写入 data/sms-pending-cancel.json 排队，
              到点由定时器自动 setStatus(8)
              进程重启后启动时自动恢复队列
```

`selftest:sms` 里有 4 项断言守着这条（排队不调接口 / 落盘 / 过窗立即取消 / 重启恢复）。

### 3.2 等很久 / 失败

| 场景 | 行为 |
|---|---|
| 短信迟迟不来 | 轮询到 `codeTimeoutMs`（默认 10 分钟），每 30s 打一次进度 |
| 号码被 Google 拒 | 立即换号，旧号进退款队列 |
| 等码超时 | 换号，旧号进退款队列 |
| 换号用尽 | 返回 `state: 'error'` + 每轮失败原因（`rounds`） |
| 面板可见性 | `onProgress({phase, round, phone, tick})` 回调，runner 写进账号状态 |

---

## 4. 用法与前端

设置弹窗（右上「设置」→ 底部「接码平台（可选）」）：

| 字段 | 说明 |
|---|---|
| 启用自动接码 | 总开关，默认关；关掉时降级后停在短信页等人 |
| API Key | 存 `config/settings.json` 的 `sms.apiKey`，密码框 |
| 服务代码 | 默认 `go`（Google，平台侧确认过的代码） |
| 国家 ID | 平台的国家**数字编号**，不是 `+86`。号码本身已带国家码，页面填号不需要这里 |
| 单号最高价 | 留空不限 |
| 等待短信（分钟） | 默认 10 |
| 最多换几个号 | 默认 2 |
| 失败自动退款 | 默认开；未满 2 分钟的自动排队延时取消 |

「测余额」按钮走 `POST /api/sms/balance`，只查 `getBalance`，不取号不花钱。

```powershell
npm run selftest:sms        # 27 项：动作解析、错误码、状态机、早取消排队、凭据掩码
npm run selftest:sms:e2e    # 6 项：真页面取号→填号→等码→填码闭环
```

单跑一条激活（不启浏览器，只验 API 和三件套）：

```powershell
node -e "const {SmsBower}=require('./src/google/smsbower.js')" # ESM 项目请用 import
node --input-type=module -e "import {SmsBower} from './src/google/smsbower.js'; const c=new SmsBower(); console.log(await c.balance()); const n=await c.getNumber(); console.log(n); const w=await c.waitCode(n.id,{timeoutMs:180000}); console.log(w); await c.safeCancel(n.id,'手动测完')"
```

---

## 5. 已知需要真机校准的点

1. **Google 短信页 DOM**：`SMS_SEL` 里的候选是按公开页面结构写的，第一次真跑一定会有一两个候选落空。
   落空时会自动 `dumpDom(page, account, 'sms-fill-phone-failed')` 落盘到 `data/artifacts/<邮箱>/`，
   按快照补候选即可，不用改逻辑。
2. **国家选择器**：Google 的 combobox 交互有三种形态（原生 select / 自定义 listbox / 只显示区号），
   `selectCountry` 失败会跳过并直接用 `+号码` 填。如果 Google 强制要求选国家，这里要按实际形态改。
3. **验证码格的形态**：已兼容「单框」和「6 个 maxlength=1 单格」两种。
4. **`country` 与 Google 账号国别必须对齐**，这是最容易导致「填号即被拒」的一项。

---

## 6. 凭据卫生

- `apiKey` 只以 `abcd***wxyz` 形式进日志（`selftest:sms` 里有断言守着）。
- 不写进 `data/artifacts`、不进 `docs`、不进 git；`config/settings.json` 已是本地配置。
- `SmsError.raw` 保留服务端原始响应用于排错，但不含 key（key 只在请求侧）。
