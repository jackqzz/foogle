# 打包说明（PACKAGING.md）

> 范围：`gugugaga-desktop`（Electron 外壳）。本文件记录**实际跑通**的打包流程、产物结构、
> 打包态与开发态的差异，以及打包过程中真实踩到的坑。
> 本次打包未改动任何源码/配置，详见文末「本次改动声明」。

---

## 0. 结论速览

| 项 | 值 |
|---|---|
| 打包命令 | `npm run dist:dir` = `electron-builder --win --dir --x64 --publish never` |
| 退出码 | **0**（首次 23.6s，热缓存 11.7s） |
| 产物目录 | `C:\Users\11818\Documents\ChatGPT\gugugaga\gugugaga-desktop\release\win-unpacked\` |
| 主 exe | `Gugugaga-Sidecar.exe` · 188,819,968 B（**180.07 MB**） |
| asar | `resources\app.asar` · 178,362 B |
| 运行时目录 | `resources\app-runtime\` · **118 files / 12,241,112 B（11.67 MB）**（含补齐的 playwright-core） |
| 整包 | `release\win-unpacked` · 190 files / 293,410,963 B（**279.82 MB**） |
| 打包态 smoke | `ok: true`，退出码 **0**，`status.appRoot` 指向 `...\win-unpacked\resources\app-runtime` |
| 源码改动 | **零**（只写 `release\**`、`docs\PACKAGING.md`、`package-check.log`） |

> ⚠️ **当前 `build.extraResources` 有缺陷：`node_modules/playwright-core` 打不进去。**
> 详见第 5 节。`release\win-unpacked` 里的 playwright-core 是本次**手工补齐**的，
> `npm run dist:dir` 原样产物只有 25 files / 358,355 B，缺 node_modules。

---

## 1. 环境前置（必须）

否则 Electron 起不来、子进程探测不到 node：

```powershell
$env:PATH = 'C:\nvm4w\nodejs;' + $env:PATH
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
```

- `ELECTRON_RUN_AS_NODE=1` 会让 packaged exe 退化成纯 node，表现为
  `Cannot read properties of undefined (reading 'isPackaged')` 或静默 exit 1。
- `C:\nvm4w\nodejs` 不在 PATH 时，`service-host.js` 的 `probeSystemNode()` 探不到系统 node，
  会退化成 `ELECTRON_RUN_AS_NODE=1 + process.execPath` 跑 `src/server.js`——能跑，但日志与排错路径不同。

---

## 2. 打包命令

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga\gugugaga-desktop
npm run dist:dir
```

- `--dir` 只要 electron dist，**不需要** winCodeSign / nsis-resources；
  本次两次打包都**没有**触发签名工具下载（日志：`no code signing certificate configured, signing is skipped`）。
- 只有做安装包（`npm run dist` → `--win nsis`）时才可能去拉 `winCodeSign`（~5 MB）。
- `--publish never` 必须保留，否则配置里带 GH_TOKEN/publish 时会尝试上传产物。

### 若 electron dist 被删/没装好

```powershell
npx electron-builder --win --dir --x64 --publish never --config.electronDist=node_modules/electron/dist
```

`--config.electronDist` 让 builder 复用已有的 electron 解压目录，跳过 `@electron/get` 下载。

---

## 3. 产物结构

```
release\win-unpacked\
├─ Gugugaga-Sidecar.exe          188,819,968 B   ← 就是 electron.exe 改名
├─ *.dll / *.pak / locales\      electron 33.4.11 运行时
└─ resources\
   ├─ app.asar                   178,362 B       ← main.js / service-host.js / preload.js / renderer/**
   └─ app-runtime\                               ← extraResources（上级仓库运行时）
      ├─ package.json
      ├─ config\settings.example.json
      ├─ public\{index.html,app.js,...}
      ├─ src\{server.js,browser.js,store.js,stealth.js,...}
      └─ node_modules\playwright-core\            ← ⚠️ 当前必须手工补齐，见第 5 节
```

必须存在（`npm run dist:dir` 原样产出实测）：

| 路径 | Test-Path |
|---|---|
| `app-runtime\src\server.js` | True |
| `app-runtime\public\index.html` | True |
| `app-runtime\public\app.js` | True |
| `app-runtime\package.json` | True |
| `app-runtime\config\settings.example.json` | True |
| `app-runtime\node_modules\playwright-core\package.json` | **False（缺陷）** → 补齐后 True |

必须不存在（全新目录实测，全为 False）：

| 路径 | Test-Path |
|---|---|
| `app-runtime\node_modules\electron` | False |
| `app-runtime\profiles` | False |
| `app-runtime\data\db.json` | False |

---

## 4. 打包态 vs 开发态

| 维度 | 开发态（`npx electron .` / `启动.cmd`） | 打包态（`Gugugaga-Sidecar.exe`） |
|---|---|---|
| `app.isPackaged` | false | **true** |
| `APP_ROOT`（main.js L12-14） | `path.resolve(__dirname, '..')` → 上级仓库 `gugugaga\` | `path.join(process.resourcesPath, 'app-runtime')`→ `...\resources\app-runtime` |
| `__dirname` | 真实磁盘目录 | **asar 内虚拟路径** `...\resources\app.asar` |
| `main.js`/`preload.js`/`renderer` | 明文文件，可直接改 | 在 `app.asar` 内，改完必须重新打包 |
| 启动方式 | `启动.cmd` → `node_modules\electron\dist\electron.exe .` | 直接双击 `release\win-unpacked\Gugugaga-Sidecar.exe` |
| 开机自启 args（L63） | `[path.resolve(__dirname)]` | `[]` |
| 桌面设置落盘 | `app.getPath('userData')` | 同左（`%APPDATA%\gugugaga-desktop\desktop-settings.json`） |
| 服务子进程 node | 系统 node | 系统 node；无则 `ELECTRON_RUN_AS_NODE=1 + process.execPath` |

要点：

1. **`__dirname` 进 asar** —— `ICON = path.join(__dirname,'build','icon.png')`、
   `win.loadFile(path.join(__dirname,'renderer','index.html'))` 仍然有效，因为 Electron 的 fs 层能读 asar；
   但任何 `fs.realpathSync`、`child_process` 传 `__dirname` 的用法都会拿到 `...app.asar\...` 这种伪路径，
   不能给外部程序（比如 `node`）当路径用。
2. **`APP_ROOT` 是唯一分界** —— `src/**`、`public/**`、`config/`、`data/`、`profiles/` 全部走 `APP_ROOT`，
   所以安装包里必须有一份完整可跑的 `app-runtime`，不能只靠 asar。
3. **`启动.cmd` 只适用于开发目录** —— 它 `cd /d "%~dp0"` 后调
   `node_modules\electron\dist\electron.exe .`，打包后既没有 `node_modules\electron`，
   也没有可写的工程目录。发布给用户就双击 exe；要桌面入口就建快捷方式指向 exe。
4. 单实例锁（`requestSingleInstanceLock`）在两种形态都生效；smoke 模式走的是另一条分支，不抢锁。

---

## 5. `extraResources` 的 filter 与当前缺陷

现有配置（`package.json` → `build.extraResources[0]`）：

```json
{ "from": "..", "to": "app-runtime",
  "filter": ["src/**", "public/**", "package.json", "config/settings.example.json",
             "node_modules/playwright-core/**", "!node_modules/**/*.md", "!node_modules/**/*.ts"] }
```

白名单式过滤的**意图**是对的：

- 只放 `src` / `public` / 根 `package.json` / `config/settings.example.json` / `playwright-core`；
- 因此 `node_modules\electron`（约 300 MB 的构建期依赖）、`profiles\`（真账号浏览器档案）、
  `data\db.json`（真库）、`scripts\`、`samples\`、`analysis\` **天然落不进安装包**；
- `!node_modules/**/*.md`、`!node_modules/**/*.ts` 再削掉文档与 TS 源，省体积。

### 但 filter 里的 `node_modules/playwright-core/**` 永远不生效

`electron-builder@26.18.0` 的 `app-builder-lib/out/util/filter.js`：

```js
function createFilter(src, patterns, excludePatterns) {
  return (file, stat) => {
    ...
    const relative = getRelativePath(file, srcWithEndSlash, stat);
    // filter the root node_modules, but not a subnode_modules
    if (relative === "node_modules") return false;   // ← 无条件剔除「源根」的 node_modules
    ...
  };
}
```

本项目 `from: ".."`，复制源根就是上级仓库 `gugugaga\`，于是 `..\node_modules` 的相对路径**恰好是**
`node_modules` → 直接返回 false → `copyDir` 不递归 → 整棵子树被剪掉。
`node_modules/playwright-core/**` 写得再对也匹配不到文件。

实测（`release/_audit/filter-probe.js` 直接调用同一个 `createFilter`）：

```
true   src/
true   public/
true   package.json
true   config/
false  node_modules/                                ← 目录被拒 → 子树整体丢失
true   node_modules/playwright-core/
true   node_modules/playwright-core/package.json    ← 白写
```

**为什么 smoke 没抓到**：产物就躺在仓库里，`createRequire` 从
`release\win-unpacked\resources\app-runtime\src\pw.js` 逐级向上找到了
`gugugaga\node_modules\playwright-core`。挪到没有祖先 `node_modules` 的目录立刻：

```
NOT_FOUND -> MODULE_NOT_FOUND Cannot find module 'playwright-core'
```

即：**装到用户机器上（`%LOCALAPPDATA%\Programs\...`）浏览器链路会直接炸**，
`src/pw.js` 只会抛「未找到 playwright-core，请先在项目目录执行: npm i」。

### 正确修法（需改 `package.json`，本次未改）

给 `extraResources` 加**第二条**，把源根下移到 `playwright-core` 本身，绕开源根 `node_modules` 判定：

```json
"extraResources": [
  { "from": "..", "to": "app-runtime",
    "filter": ["src/**", "public/**", "package.json", "config/settings.example.json"] },
  { "from": "../node_modules/playwright-core", "to": "app-runtime/node_modules/playwright-core",
    "filter": ["**/*", "!**/*.md", "!**/*.ts"] }
]
```

（第一条里的 `node_modules/...` 与 `!node_modules/...` 可以删掉，属于死规则。）

### 临时补齐（本次对 `release\` 做的等价操作，未触碰源码）

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga\gugugaga-desktop
robocopy ..\node_modules\playwright-core `
         release\win-unpacked\resources\app-runtime\node_modules\playwright-core `
         /E /XF *.md *.ts /NFL /NDL /NJH /NJS
```

结果：93 files / 11,882,757 B（源 116 files，按 filter 语义削掉 23 个 `.md`/`.ts`）。
验证：`require(packaged playwright-core)` 可加载（1.65.1）；`src/pw.js` 的 `loadPlaywright()` 解析成功。

---

## 6. 重打包与体积

```powershell
$env:PATH = 'C:\nvm4w\nodejs;' + $env:PATH
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
cd C:\Users\11818\Documents\ChatGPT\gugugaga\gugugaga-desktop

npm run dist:dir                              # 目录形态，11~25s
# 修好 extraResources 后一次性到位；在修之前需要补第 5 节的 robocopy

npm run dist                                  # NSIS 安装包 → release\Gugugaga-Sidecar-Setup-0.1.0-x64.exe
```

| 构成 | 体积 |
|---|---|
| electron 运行时（exe+dll+pak+locales） | ≈ 268 MB |
| `app.asar` | 0.17 MB |
| `app-runtime` 原样 | 0.34 MB（25 files） |
| `app-runtime` 补齐 playwright-core | 11.67 MB（118 files） |
| `win-unpacked` 合计 | 279.82 MB |

`app-runtime` 里最大的单块永远是 `node_modules/playwright-core`（11.3 MB），其次 `src/stealth.js`(51 KB)+`store.js`(49 KB)。

---

## 7. 已知坑

1. **`winCodeSign` 首次下载**：只影响 `--win nsis` / 签名。`--dir` 不需要；
   若卡在 `downloading winCodeSign`，是没网/被墙，加 `--config.win.signAndEditExecutable=false`
   或保持 `--dir` 即可绕开。本次两次 `--dir` 均未触发。
2. **`--publish never`**：务必保留，防止误推。
3. **smoke 会假阳性**：`--smoke` 只打 `/api/health`、`/api/accounts`、`/api/config`，
   不启动浏览器，因此**测不出 playwright-core 缺失**（module 解析还能向上找到仓库里的副本）。
   真正的打包体检必须验 `app-runtime\node_modules\playwright-core` 是否存在 + 在无祖先
   `node_modules` 的目录里 `require.resolve('playwright-core')`。
4. **运行时会往安装目录写东西**：`src/server.js` 启动即在 `APP_ROOT` 下创建
   `config/settings.json`、`profiles\`、`data\`。NSIS 配的是 `perMachine: false`
   （装到 `%LOCALAPPDATA%\Programs`，可写），所以没问题；**但若用户手动装进
   `C:\Program Files`，配置与档案会写不进去**。要彻底解决需把 `profilesDir`/`dataDir`
   指到 `app.getPath('userData')` —— 属于源码改动，本次未做。
   同理：跑过 smoke 的产物会多出这三个东西，交付前应清掉（本次已清理）。
5. **`ELECTRON_RUN_AS_NODE` 残留**：CI 里上一次 electron 子进程可能污染环境变量，
   打包/启动前统一清空。
6. **asar 里的 `__dirname`**：不要把 asar 内路径交给外部 `node` 进程。
   `service-host.js` 用的是 `APP_ROOT`（真实磁盘路径），这点是对的。
7. **`npmRebuild: false`**：本包没有原生模块，保留即可，省掉 `electron-rebuild` 环节。

---

## 8. 交付前自检清单

```powershell
cd C:\Users\11818\Documents\ChatGPT\gugugaga\gugugaga-desktop
$root = 'release\win-unpacked\resources\app-runtime'

# 结构
Get-Item release\win-unpacked\Gugugaga-Sidecar.exe | Select-Object Name,Length
Test-Path release\win-unpacked\resources\app.asar
'src\server.js','public\index.html','public\app.js','package.json',
'config\settings.example.json','node_modules\playwright-core\package.json' |
  ForEach-Object { '{0,-50} {1}' -f $_, (Test-Path (Join-Path $root $_)) }

# 禁止项
'node_modules\electron','profiles','data\db.json' |
  ForEach-Object { '{0,-50} {1}' -f $_, (Test-Path (Join-Path $root $_)) }

# 体积
Get-ChildItem $root -Recurse -File -Force | Measure-Object Length -Sum

# 启动
$env:PORT='8791'
& "release\win-unpacked\Gugugaga-Sidecar.exe" --smoke 2>&1 | Tee-Object package-check.log -Append

# 残留
Get-NetTCPConnection -LocalPort 8791 -ErrorAction SilentlyContinue
Get-Process -Name 'Gugugaga-Sidecar' -ErrorAction SilentlyContinue
```

判定：`SMOKE_RESULT` 里 `"ok": true`、`status.appRoot` 形如
`...\win-unpacked\resources\app-runtime`、退出码 0。

---

## 9. 打包快照与并行编辑

本次验证的产物是 **2026-12-01 21:23:21** 的快照（`app.asar` 与 exe 的 LastWriteTime）。
打包期间仓库源码仍在被并行修改，快照之后又有文件变动：

| 文件 | 快照内 | 当前源码 |
|---|---|---|
| `renderer/app.js` | 21:2x 版本 | 21:27:54 仍在改 |
| `src/store.js`（上级） | 49,249 B | 49,478 B |
| `public/app.js`（上级） | 快照版本 | 已改 |

含义：

- 已验证的链路（`main.js` / `service-host.js` / `src/server.js` / `api`）都是快照内的版本，smoke 通过有效；
- `renderer/**` 的 UI 改动**不进 `--smoke` 覆盖范围**（smoke 不开窗口），所以快照里的 UI 与最新源码不同步，
  但内部自洽（与 20:48 的 `index.html` 配套）；
- **源码改完后必须重新打包一次**，且重打后要再补一遍第 5 节的 robocopy（或先把 `extraResources` 修好）。

```powershell
npm run dist:dir
robocopy ..\node_modules\playwright-core `
         release\win-unpacked\resources\app-runtime\node_modules\playwright-core `
         /E /XF *.md *.ts /NFL /NDL /NJH /NJS
$env:PORT='8791'; & "release\win-unpacked\Gugugaga-Sidecar.exe" --smoke
```

## 10. 本次改动声明

- **改动源码：零。** 未触碰 `main.js`、`service-host.js`、`preload.js`、`renderer/**`、
  `build/**`、`package.json`，以及上级仓库 `gugugaga\src`、`public`、`scripts`。
- 新增/改动文件仅限：
  - `release\**`（打包产物 + `release\_audit\filter-probe.js` 诊断脚本）
  - `docs\PACKAGING.md`（本文件）
  - `package-check.log`（自检输出）
- 未执行 `npm install`，未 `git commit` / `git push`。
