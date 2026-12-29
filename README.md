# DSH 自动升级插件（@duma520/dsh-auto-upgrade）

**一句话**：给 DeepSeek Harness（DSH）桌面端装上一套「发现官方新版 → 校验 → 备份 → 静默安装 → 重启 → 升级全局 CLI 与官方插件 → 逐项终验」的自动升级流水线。

**适合谁**：长期使用 DSH 桌面端、希望及时跟进官方版本，又不想每次手动下载安装包、手动升级 CLI 与官方插件的用户。

**解决什么问题**：官方稳定版 feed 出现 100% 全量版本时，插件自动完成升级并把每一步的证据写进日志/历史记录；忙碌会话期间不会打断你；升级前完整备份可一键回滚。

- 插件名：`@duma520/dsh-auto-upgrade`
- 当前版本：`1.1.0`（2026-12-18）
- 许可：MIT
- 分发形态：本地 link 插件（无需构建，客户端 bundle 是纯 ESM 源码）；GitHub Release 提供整合 zip 下载

---

## 目录

1. [零基础入门](#零基础入门)
2. [界面逐项说明](#界面逐项说明)
3. [功能清单](#功能清单)
4. [完整操作示例](#完整操作示例)
5. [配置文件详解](#配置文件详解)
6. [工作原理（技术参考）](#工作原理技术参考)
7. [HTTP 接口与 AI 工具](#http-接口与-ai-工具)
8. [排错手册](#排错手册)
9. [FAQ](#faq)
10. [版本更新简介](#版本更新简介)
11. [已知限制与安全说明](#已知限制与安全说明)
12. [目录结构](#目录结构)
13. [开发与回归测试](#开发与回归测试)
14. [贡献与许可](#贡献与许可)

---

## 零基础入门

### 它装在哪

- **插件源码**：解压到任意目录，下文以 `<插件目录>` 代指
- **在 profile 里登记**：`%USERPROFILE%\.dsh\profiles\desktop\package.json` 的 `dependencies` 增加 `"@duma520/dsh-auto-upgrade": "link:<插件目录>"`，并把 `@duma520/dsh-auto-upgrade` 加进 `dsh.profile.bundles`
- **联接**：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\@duma520\dsh-auto-upgrade` → 指向源码目录（junction）
- **数据目录**：`%USERPROFILE%\.dsh\dsh-auto-upgrade\`（配置、状态、日志、pending、history、下载的安装包）
- **备份目录**：`<backupRoot>\dsh-auto-upgrade-<版本>-<时间>\`

### 第一次用要点哪几下

1. 重启 DSH（设置了会自动把插件加载出来，无需手工点安装）。
2. 打开 **设置** → 左侧找到 **「DSH 自动升级」**（排序第 42 位左右，在「重启 DSH」附近）。
3. 面板顶部会显示当前桌面端版本、最新版本、阶段进度条。
4. 默认配置下，插件加载 **25 秒后**自动做第一次检查，之后每 **6 小时**检查一次；发现全量新版且所有会话空闲时会自动下载安装并重启。
5. 想立刻检查：点 **「检查并升级」**。想临时关掉自动检查：把 **「总开关」** 关掉（改了就落盘，没有保存按钮）。
6. 升坏了想退回去：点 **「回滚到升级前版本」**（会用升级前的备份还原桌面端安装目录并重启）。

---

## 界面逐项说明

设置页里的「DSH 自动升级」分区：

| 界面元素 | 作用 | 取值 / 说明 | 推荐值 | 什么时候改 |
|---|---|---|---|---|
| 总开关 `enabled` | 是否允许定时检查与自动安装 | 开 / 关 | 开 | 临时不想被升级打扰时关掉 |
| 自动安装并重启 `autoInstall` | 发现**全量**新版时是否自动下载安装 | 开 / 关 | 开 | 想手动确认后再装 → 关（此时界面显示发现新版，等你点按钮） |
| 同步升级全局 CLI `includeCli` | 重启后是否 `npm install -g @deepseek-ai/dsh@<目标版本>` | 开 / 关 | 开 | 不用命令行版 / 想自己管 CLI → 关 |
| 同步升级官方插件 `includeOfficialPlugins` | 重启后是否把 profile 里 `@deepseek-ai/*` 官方插件升到同版本 | 开 / 关 | 开 | 想自己控制官方插件版本 → 关 |
| 等待空闲再装 `autoInstallWaitIdle` | 有会话在跑时先等它空闲再升级 | 开 / 关 | 开 | 不介意被打断 → 关 |
| 进度条 | 显示当前阶段与百分比 | 进入「等待/检查/下载」类不确定阶段时为条纹动画 | — | — |
| 当前版本 / 最新版本 | 已安装的桌面端 exe 版本 / feed 上的版本 | semver 带预发布后缀，如 `0.3.0-rc.4` | — | — |
| 阶段说明 | 人话描述正在做什么 | 见下表 STAGES | — | — |
| 「检查并升级」 | 手动触发一次检查；发现新版即忽略灰度限制直接升级 | 已有流程进行中时返回提示 | — | 想立即升级 |
| 「取消」 | 取消等待空闲 / 下载 / 校验 / 备份阶段 | 安装程序已启动后不能取消 | — | 不想等了 |
| 「回滚到升级前版本」 | 用最近一次升级的备份还原桌面端 | 需存在 `desktopBackupDir` 且当前版本不等于升级前版本 | — | 新版有问题 |
| 日志 | 最近 200 行运行日志（`details` 展开） | 带 `[HH:MM:SS]` 时间戳 | — | 排查问题 |

**阶段（stage）对照**：

| stage | 中文含义 | 百分比 |
|---|---|---|
| `idle` | 尚未检查 | 0 |
| `checking` | 正在检查更新 | 3 |
| `up-to-date` | 已是最新版本 | 100 |
| `update-available` | 发现新版本，等待手动升级 | 0 |
| `update-available-staged` | 发现灰度中的新版本，不自动升级 | 0 |
| `waiting-idle` | 等待运行中的会话结束 | 2（不确定） |
| `downloading` | 正在下载安装包 | 5 起，按字节递增到 45+ |
| `verifying` | 正在校验安装包（大小 / SHA512 / 数字签名） | 52 |
| `backing-up` | 正在备份桌面端与 profile 快照 | 60 |
| `installing` | 安装程序已启动，DSH 即将重启 | 75 |
| `awaiting-stage-b` | 新版本已启动，等待继续升级 CLI 与官方插件 | 80 |
| `post-upgrade` | 正在升级全局 CLI 与官方插件 | 84 起（官方插件 86，CLI 92，豁免 96，终验 98） |
| `done` | 升级完成 | 100 |
| `failed` | 升级失败 | 0 |
| `cancelled` | 已取消 | 0 |
| `rolling-back` | 正在回滚到升级前版本 | 30 |

面板与 `plugins.bundle.config` 里也各注册了一份相同面板（后者是插件管理页里的紧凑版），两处共享同一个后端实例，状态实时同步（前端每 1.5 秒轮询 `/info`）。

---

## 功能清单

1. **官方 stable feed 检查**：拉取 `https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml`（与 `resources/app-update.yml` 的 provider.url 一致），解析 `version / files / path / sha512 / size / releaseDate / stagingPercentage`。版本比较用内置 semver：`rc.10 > rc.4`、正式版 `> 同号预发布版`、`0.3.0 > 0.4.0-rc.1` 为假。
2. **只在 100% 全量时自动升级**：`stagingPercentage` 存在且 `< 100` 时记为「灰度中」，自动流程只提示不下载；字段缺失按 electron-updater 语义视为全量；**手动点击「检查并升级」/ AI 工具 `check` 忽略灰度限制**。
3. **忙碌会话不打断**：自动安装前探测 DSH 当前活跃会话（通过 `agents` 服务 / 会话快照），有 `running` 的会话就每 10 秒重探，最长等 30 分钟；超时放弃本轮，等下一个检查周期。探测不到会话服务时同样放弃自动安装，转成手动提示（不会盲目重启）。
4. **下载**：流式写盘并汇报进度（节流），支持 `AbortController` 取消；下载带重试与退避；只有单个 `stagingPercentage` 判断，不读 GitHub Release。
5. **三重校验**：文件大小、SHA512（对照 feed 的 base64）、Authenticode 数字签名（PowerShell `Get-AuthenticodeSignature`，要求 `Status == Valid` 且签名主体包含 `signerMustContain`，默认 `DeepSeek`）。任一不过 → 进入 `failed`，不备份、不安装。
6. **升级前备份**：用 `robocopy` 镜像备份桌面端安装目录（剔除 `resources/runtime` 等可重建大目录以控制体积与时间），并快照 profile 的 `package.json / pnpm-lock.yaml / compatibility.json / cordis.patch.yml / pnpm-workspace.yaml`。
7. **脱离进程树的安装 worker**：通过 WMI `Win32_Process.Create` 启动 `powershell.exe -File scripts/upgrade-worker.ps1`，等待 20 秒（留出给用户/会话看到提示的时间）→ 关闭并结束 DSH 进程 → 静默运行 NSIS 安装包 `/S` → 轮询 exe 版本是否到目标版本 → 启动新版 DSH → 写 `upgrade-result.json`。安装失败会自动用备份还原（robocopy /MIR）并重启旧版。
8. **阶段 B（新版本启动后续跑）**：插件在启动时发现 `pending.json` 的 `status` 为 `installing`（worker 还没收尾）或 `awaiting-stage-b` 时自动续跑：
   - 确认桌面端 exe 版本 = 目标版本；
   - 用新桌面端自带的 `resources/runtime/cli/bin/dsh.cmd plugin --profile desktop add @deepseek-ai/<pkg>@<目标版本>` 升级 profile 里的官方插件（批量失败则逐个重试，再逐个复核版本）；
   - `npm install -g @deepseek-ai/dsh@<目标版本>` 升级全局 CLI；
   - 为 `compatibility.json` 中**已包含旧版本**的既有豁免键追加目标版本（**绝不新增键**、不动只有其他版本的键）；
   - 逐项终验（exe 版本、app.asar 运行时版本、app.asar 内 dsh 版本、官方插件版本、全局 CLI 版本、既有豁免覆盖），结果写入 `history/<版本>-<时间>.json`，并追加到 `~/.dsh/软件升级迭代记录.md`（插在「下次改动模板」之前，不重复追加）；
   - 全部通过 → `done`；否则 `failed` 并逐项列出失败原因（桌面端已升好的部分不受影响）。
9. **历史与日志**：状态与最近 200 行日志落盘 `state.json`（`Store` 每次写都原子替换）；历史记录在 `history/`；安装日志在备份目录的 `upgrade.log / rollback.log`。
10. **回滚**：面板按钮或工具 `rollback` → 校验 pending 存在 `desktopBackupDir`、状态为 `done/failed`、当前版本 ≠ 升级前版本 → 启动 `scripts/rollback-worker.ps1`（同样走 WMI）等待 8 秒后结束 DSH → `robocopy /MIR` 用备份恢复安装目录 → 核对 exe 版本回到 `fromVersion` → 重启。阶段 B 顺带升过的 CLI 与官方插件**不会**被降级（它们仍兼容旧桌面端；如需降级请手动 `npm install -g @deepseek-ai/dsh@<旧版本>` 与 `dsh plugin --profile desktop add ...`）。
11. **AI 工具 `dsh_auto_upgrade`**：让任意会话里的模型都能查状态 / 触发检查 / 取消 / 回滚 / 改配置。
12. **纯本地、零构建**：服务端 ESM + 客户端 `window.__ModuleLoader__.load` 模式，不需要编译打包，改完源码重启即生效。

---

## 完整操作示例

### 示例 1：默认全自动（最常见）

1. 重启 DSH 让插件加载。
2. 25 秒后插件自动检查 feed；若已是最新，面板显示「已是最新版本」，进度条 100%。
3. 某天官方发布 `0.3.0-rc.5` 且 feed 里 `stagingPercentage` 为 `100`（或没有该字段）。
4. 插件自动检查发现新版 → 探测会话：若无活跃会话立即开始；若有，每 10 秒重探直到空闲。
5. 面板进度依次：`downloading`（下载）→ `verifying`（校验）→ `backing-up`（备份）→ `installing`（写入 pending 并投递 worker）。
6. 20 秒后 DSH 自动关闭，静默安装，重启；新版本启动后插件自动进入 `post-upgrade`，升级官方插件与 CLI，再做终验。
7. 最终面板显示「升级完成」，点开日志能看到每一项 `终验 · xxx：通过`。

### 示例 2：只提示，不自动装（保守模式）

在面板里关闭 **「自动安装并重启」**（或调用工具 `set_config` 传 `{"autoInstall": false}`）→ 配置立即写入 `config.json`。

- 之后自动检查只把阶段置为 `update-available`（灰度中的为 `update-available-staged`），不下载、不重启。
- 你方便时点 **「检查并升级」**；它等价于手动触发，忽略灰度限制，流程与示例 1 的第 5~7 步相同。

### 示例 3：临时不想被打扰 / 中途取消

- 关闭 **「总开关」** → 定时检查与首次检查全部停止（已经在跑的流程不受影响）。
- 若已经在「等待空闲」或「下载/校验/备份」阶段，点 **「取消」**：阶段变为 `cancelled`，不安装；「等待空闲」会在下一次探测前就退出。
- 安装程序已启动（`installing`）后不能取消，按钮会提示「安装程序已启动，无法取消」。

### 示例 4：升级后想回滚

1. 面板点 **「回滚到升级前版本」**。
2. 插件核对备份目录存在、当前不是旧版本后，写入 `rolling-back` 并投递回滚 worker。
3. 8 秒后 DSH 关闭，worker 用备份镜像还原 `<installDir>`，核对 exe 版本回到升级前，自动重启。
4. 回滚结果写入备份目录的 `rollback.log` 与数据目录的 `rollback-result.json`。

---

## 配置文件详解

路径：`%USERPROFILE%\.dsh\dsh-auto-upgrade\config.json`（UTF-8）。首次加载由默认值落盘；以后面板改任何一项都会**立即**原子写入（临时文件 + rename），没有「保存」按钮。读取时会逐键合并默认值，手改漏字段不会出错；JSON 损坏时回退默认值。

| 字段 | 类型 | 默认值 | 取值范围 / 校验 | 含义 | 改错会怎样 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | 布尔 | 总开关：关闭后不做定时检查 | 传非布尔 → 接口报错，原值不变 |
| `autoInstall` | boolean | `true` | 布尔 | 发现全量新版是否自动安装并重启 | 关闭后只在界面提示 |
| `includeCli` | boolean | `true` | 布尔 | 重启后是否升级全局 CLI | 关闭则阶段 B 跳过 CLI 并在终验里剔除该项 |
| `includeOfficialPlugins` | boolean | `true` | 布尔 | 重启后是否升级 profile 里的官方插件 | 关闭则跳过官方插件并剔除终验该项 |
| `checkIntervalHours` | number | `6` | 0.5 ~ 168，越界会被夹到边界 | 定时检查间隔（小时） | 非数字报错；过小会频繁请求 feed |
| `firstCheckDelaySeconds` | number | `25` | 5 ~ 3600 | 插件加载后多久做第一次检查 | 过小会拖慢启动 |
| `autoInstallWaitIdle` | boolean | `true` | 布尔 | 自动安装前是否等待所有会话空闲 | 关闭则即使有会话在跑也会直接升级重启 |
| `idlePollSeconds` | number | `10` | 3 ~ 120 | 等待空闲的轮询间隔（秒） | 过小会增加服务查询频次 |
| `maxIdleWaitMinutes` | number | `30` | 1 ~ 1440 | 等空闲的最长时间（分钟），超时放弃本轮 | — |
| `feedUrl` | string | `https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml` | 必须 `http(s)://` 开头，否则报错保持原值；读取时非法值回退默认 | 官方 stable feed 地址 | 填错 URL → 检查失败并记日志（不影响已安装版本） |
| `installDir` | string | 见 `lib/config.js`（源码内置的示例默认值） | 非空 | 桌面端安装目录；请改成你机器上的实际安装目录 | 填错 → 读不到版本、安装到错地方；安装 worker 按此目录校验 exe |
| `backupRoot` | string | 见 `lib/config.js`（源码内置的示例默认值） | 非空 | 备份根目录（请改成你机器上的可写目录）； 备份根目录；每次升级在其下建 `dsh-auto-upgrade-<目标版本>-<时间>`（另有兼容/历史备份目录） | 填到空间不足的分区 → 备份失败、升级中止（不安装） |
| `signerMustContain` | string | `DeepSeek` | 任意字符串（空串会被 `normalizeConfig` 回退？不，允许空；但空串意味着任何 Valid 签名都过，不建议） | 安装包签名主体必须包含的串 | 改成不匹配的值 → 校验永远失败 |
| `appendIterationRecord` | boolean | `true` | 布尔 | 完成后是否往 `~/.dsh/软件升级迭代记录.md` 追加记录 | 文件不存在时自动跳过并返回原因 |
| `writeExemptions` | boolean | `true` | 布尔 | 是否为既有豁免键追加新版本 | 关闭 → 旧版豁免不覆盖新版本，可能让三方插件在新版被拦 |
| `keepDownloads` | number | `2` | 1 ~ 10（取整） | 保留最近几个已下载安装包 | 其它旧安装包在校验后清理 |
| `npmPath` | string | `""` | 可空，为空自动探测（`where npm` / 常见安装路径等） | 覆盖 npm.cmd 路径（路径含空格也可以） | 填错 → 阶段 B CLI 升级失败并记入终验错误 |

### 完整 JSON 示例

> 下表中 `installDir` / `backupRoot` 写的是**示例路径**，请换成你机器上的实际安装目录与备份目录；代码内置的默认值同样只是目录示例。

```json
{
  "enabled": true,
  "autoInstall": true,
  "includeCli": true,
  "includeOfficialPlugins": true,
  "checkIntervalHours": 6,
  "firstCheckDelaySeconds": 25,
  "autoInstallWaitIdle": true,
  "idlePollSeconds": 10,
  "maxIdleWaitMinutes": 30,
  "feedUrl": "https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml",
  "installDir": "D:\\Apps\\DeepSeek Harness",
  "backupRoot": "D:\\DSH\\backup",
  "signerMustContain": "DeepSeek",
  "appendIterationRecord": true,
  "writeExemptions": true,
  "keepDownloads": 2,
  "npmPath": ""
}
```

### 数据目录里的文件

| 文件 | 说明 |
|---|---|
| `config.json` | 配置（见上） |
| `state.json` | 当前阶段、百分比、消息、最近 200 行日志、最近检查信息、上次结果 |
| `pending.json` | 本次升级的上下文：`fromVersion`、`targetVersion`、`installDir`、`exeName`、`profileDir`、`backupDir`、`desktopBackupDir`、`includeCli`、`includeOfficialPlugins`、`status`（`installing / awaiting-stage-b / done / failed / rolling-back`）、`result`、`rollbackRequestedAt` 等 |
| `worker-plan.json` | 交给 PowerShell worker 的计划（安装包路径、版本、日志/结果文件路径、等待秒数等） |
| `upgrade-result.json` / `rollback-result.json` | worker 回写的执行结果（`ok`、`exitCode`、`version`、`finishedAt` 等） |
| `history/<版本>-<时间>.json` | 每次阶段 B 的终验明细（检查项 expected/actual/ok、errors、historyFile） |
| `logs/`、`downloads/` | 日志目录 / 下载缓存（安装包命名为 `deepseek-harness-<版本>-win-x64.exe`） |
| `run-*.cmd` | 阶段 B 临时批处理（执行完清空为 `@echo off`） |

---

## 工作原理（技术参考）

### 数据流

```
stable.yml (官方 feed)
   │ fetchFeedText / parseFeed
   ▼
Engine.checkForUpdate({trigger:'auto'|'manual'})
   │ compareVersions(feed.version, current exe version)
   ├─ 不比当前新 ──────────────────────► up-to-date
   ├─ auto 且灰度 ─────────────────────► update-available-staged
   ├─ auto 且 autoInstall=false ────────► update-available
   ├─ auto 且 autoInstallWaitIdle ──────► probeIdle 循环（每 idlePollSeconds，最多 maxIdleWaitMinutes）
   ├─ 下载（可 abort）──────────────────► downloading
   ├─ 校验（大小 / SHA512 / 签名）───────► verifying ──失败──► failed（不备份）
   ├─ 备份（桌面端 robocopy /MIR + profile 快照）► backing-up ──失败──► failed
   ├─ 写 pending=installing + worker-plan.json
   └─ WMI 投递 upgrade-worker.ps1 ──────► installing（旧进程 20 秒后退出）
                                              │
                                 PowerShell worker：停 DSH → installer.exe /S → 核对 exe 版本 → 启动新版
                                              │
新版本 DSH 启动 → 插件 apply → Engine.start → _recoverOnStartup()
   │ pending.status ∈ {installing, awaiting-stage-b}
   ▼
runStageB()：核对 exe → 官方插件 (dsh.cmd plugin add) → 全局 CLI (npm i -g) → 既有豁免追加 → 终验 → history + 迭代记录
   ▼
done / failed
```

### 关键设计决策

- **判定只认官方 feed**：GitHub Release 页仅作界面辅助链接，不参与版本比较（桌面端自动更新走的就是 electron-updater 的 stable.yml）。
- **自动升级只在全量**：`stagingPercentage >= 100` 或缺失才自动；该规则是硬编码，不提供关闭项。手动触发是用户明确意图，因此忽略灰度。
- **阶段 B 的官方插件升级必须走新桌面端自带的 `dsh.cmd`**：CLI 对 desktop profile 有「仅 Electron 宿主可管理」的防护，但桌面端内置的 `dsh.cmd` 设置了 `ELECTRON_RUN_AS_NODE=1` 并带 `manageDesktopProfile` 能力，等价于官方自己管理，不会被拦。
- **兼容性豁免只追加、不新增键**：只有原本就包含 `fromVersion` 的 `pkg@ver` 键才会被追加 `targetVersion`；给没有豁免记录的三方插件新建豁免等于绕过兼容性检查，插件不做。
- **worker 必须脱离进程树**：安装/回滚都会结束 DSH 自身进程，所以用 WMI `Win32_Process.Create` 起 PowerShell，20 秒（回滚 8 秒）缓冲后动手；结果写到独立结果文件供重启后的插件读取。
- **失败不拖累已完成部分**：阶段 B 任何子步骤失败不会自动降级已升好的桌面端，只会让终验 `failed` 并列出具体哪项没过；回滚是显式操作。

### 时序与限流

- 检查间隔最小 0.5 小时，首次延迟最小 5 秒。
- 下载与校验都是单实例：`Engine` 用 `_running` / `ACTIVE_STAGES` 防重入；HTTP `/check` 与工具 `check` 在已有流程时直接返回提示（409 / 文本）。
- 会话探测间隔 `idlePollSeconds`（默认 10 秒，最小 3 秒）。
- 面板轮询 `/info` 每 1500 毫秒一次，只读 JSON；日志回传由服务端环形缓冲控制（200 行），不会无限增长。

### 时间与缓存

- `currentVersion()` 带 5 秒缓存；`currentVersion(true)` 强制重新读取 exe 版本。
- feed 拉取用 `cache: 'no-store'`，30 秒超时；失败时 `check` 记录错误，不清空已安装版本信息。
- 首次检查由 `start()` 调 `_schedule()` 用 `setTimeout` 安排，之后用 `setInterval` 每 `checkIntervalHours` 触发一次（若正在跑则跳过本轮）。

---

## HTTP 接口与 AI 工具

前缀：`/@duma520/dsh-auto-upgrade/api`（JSON，`charset=utf-8`，`cache-control: no-store`）。通过 DSH 自己的 `webServer` 注册（`kind: 'prefix'`），随插件卸载自动注销。

| 方法与路径 | 请求体 | 响应 | 说明 |
|---|---|---|---|
| `GET /info` | — | `{ok:true, info:{stage,percent,indeterminate,message,currentVersion,latest,pending,lastResult,check,logs,config,idle,paths,...}}` | 界面每 1.5 秒轮询 |
| `POST /check` | `{}` | `{ok:true, started:true}`；已有流程时 `409 {ok:false,error}` | 后台手动检查并升级，立即返回 |
| `POST /cancel` | — | `{ok, message}` | 取消等待/下载/校验/备份 |
| `POST /rollback` | — | 成功 `200 {ok:true,message,pid}`；否则 `409 {ok:false,message}` | 启动回滚 worker |
| `POST /config` | `{字段: 值}` 或 `{patch:{...}}` | 全部合法 `{ok:true,config,errors:[]}`；有非法字段 `400 {ok:false,config,errors:[...]}`（合法字段仍落盘） | 修改配置并立即落盘 |

**AI 工具 `dsh_auto_upgrade`**（参数 `{action, patch?}`）：

- `status`：返回当前信息 JSON（去掉完整日志，附 `recentLogs` 最近 8 条）。
- `check`：阻塞等待检查到「已投递安装 worker」或检查结束，返回人话结论；已有流程时返回提示文本。
- `cancel` / `rollback`：等价于对应按钮，返回 JSON 字符串。
- `set_config`：`patch` 必须是对象，返回 `{ok, config, errors}` 的 JSON 字符串。

---

## 排错手册

**先看哪里**：面板「日志」区 → `%USERPROFILE%\.dsh\dsh-auto-upgrade\state.json` 的 `logs` → 备份目录下的 `upgrade.log / rollback.log` → 数据目录的 `upgrade-result.json` → `history\<版本>-<时间>.json`。worker 日志为英文纯 ASCII（避免 PowerShell 编码问题）。

| 现象 | 可能原因 | 解决 |
|---|---|---|
| 设置里找不到「DSH 自动升级」 | 插件没在 profile 登记、联接断开或启动时报错 | 确认 `profiles\desktop\package.json` 的 `dependencies` 与 `dsh.profile.bundles` 都含 `@duma520/dsh-auto-upgrade`；确认 `node_modules\@duma520\dsh-auto-upgrade\package.json` 可读；看 DSH 主日志中的 `dsh-auto-upgrade` 错误；重启 DSH |
| 一直显示「已是最新版本」但官方明明发了新版 | feed 还没发布/还是灰度；或本机 DNS/代理拉不到 feed | 用浏览器打开 `feedUrl` 看 `version` 与 `stagingPercentage`；看 `state.json` 的 `check`/`logs` 是否有拉取失败；灰度版本会自动流程不装，可手动点「检查并升级」 |
| 自动检查发现了新版但不动 | `autoInstall=false`；或灰度中；或会话一直不空闲；或会话探测不可用 | 看阶段：`update-available` → 开自动化或手动点按钮；`update-available-staged` → 手动按钮；`waiting-idle` → 等或手动取消后按钮；`idle-unknown` 日志会写「未接入会话探测/agents 服务不可用」→ 插件会转手动提示，点按钮即可 |
| 提示「校验未通过」/「SHA512 不一致」/「签名无效」 | 下载被截断、代理改写、feed 与安装包版本不匹配 | 看日志里的实际大小/期望大小/签名状态；删掉 `downloads\` 里对应文件再试；若仍失败，等官方 feed 修正或手动从官方 Release 下载安装 |
| 提示「备份失败」 | `backupRoot` 磁盘空间不足/无权限/路径错误 | 清理磁盘或改 `backupRoot` 到空间充足的可写目录；插件此时不会安装 |
| 提示「启动安装 worker 失败」 | WMI 服务异常、杀软拦截脚本执行、PowerShell 执行策略 | 看日志的错误文本；确认 `powershell.exe` 存在、WMI 服务运行；确认 `scripts\upgrade-worker.ps1` 未被隔离；可手动运行同版本官方安装包 |
| 重启后卡在 `install-…`/`awaiting-stage-b` 或显示失败 | 安装包没装成功（exe 版本仍是旧版）→ 阶段 B 第一步就会失败；或官方插件/npm 网络慢 | 看 `upgrade-result.json` 与 `upgrade.log`；若 exe 版本没变，检查安装日志、`installDir` 是否正确、是否被杀软拦住；若 exe 已是新版但官方插件/CLI 失败，看 `history` 的 errors，多为 npm registry 网络问题，可稍后重试或手动执行 `dsh plugin --profile desktop add <包>@<版本>` 与 `npm i -g @deepseek-ai/dsh@<版本>` |
| 升级后某些三方插件被禁用 | 该插件声明的兼容范围不含新版本，且它原本不在 `compatibility.json` 豁免里 | 插件只给**原本已豁免旧版本**的键追加新版本，不会给新键开豁免；请更新该三方插件或自行评估后手动加豁免（风险自负） |
| 「回滚」按钮提示没有可回滚记录 / 备份不存在 | 没做过自动升级，或 `pending.json` 缺 `backupDir/desktopBackupDir`，或备份目录被清理 | 确认 `<backupRoot>\dsh-auto-upgrade-*` 里的 `desktop` 目录还在；手动备份可手工覆盖回去 |
| 回滚后仍是新版 | robocopy 失败或 exe 版本核对失败 | 看备份目录 `rollback.log` 的 robocopy 退出码；确认没有其他进程占用 `<installDir>`；核对 `fromVersion` |
| 阶段 B 全局 CLI 升级失败 | `npm` 找不到、registry 超时、权限（全局目录只读） | 看 `[npm]` 开头的日志；手动 `where npm` 并在配置里填 `npmPath`；确认 `npm config get registry` 可达；必要时用管理员终端手动 `npm i -g @deepseek-ai/dsh@<版本>` |
| 控制台里看到中文像乱码 | PowerShell 默认编码显示 UTF-8 文件导致 | 文件本身是 UTF-8；用 `read`/编辑器以 UTF-8 打开即可，`state.json` 与界面显示正常 |

---

## FAQ

1. **它会读 GitHub Release 吗？** 不读。版本判定只认 `feedUrl` 指向的官方 stable.yml；GitHub Release 只是界面上的辅助链接。
2. **新版本刚发布时是灰度的，为什么我不自动升？** 自动流程只在 feed 的 `stagingPercentage` 为 100 或缺失时才动手；这是为了避免把灰度包推给全量用户。想提前尝鲜可以手动点「检查并升级」。
3. **默认真的会自动重启 DSH 吗？** 会。默认 `autoInstall=true`、`autoInstallWaitIdle=true`；发现全量新版且有会话在跑时会先等空闲。想改成「只提示」就把 `autoInstall` 关掉。
4. **升级时会丢我的会话/聊天记录吗？** 不会。升级只换桌面端程序目录并重启进程；profile（`~\.dsh\profiles\desktop`）、会话数据、工作区都在自己的位置。插件会快照 profile 的 5 个关键文件，但不改动它们（除了阶段 B 的官方插件版本、`compatibility.json` 既有豁免追加）。
5. **「检查并升级」和自动检查有什么区别？** 手动忽略灰度限制、不等 `checkIntervalHours`；还受 `autoInstallWaitIdle` 影响吗？手动流程同样会尊重 `autoInstallWaitIdle` 的等待空闲逻辑（避免打断其他会话），但不受 `autoInstall=false` 影响。
6. **同时升级哪些东西？** 桌面端（exe/app.asar）→ 重启后：profile 里 `@deepseek-ai/*` 官方插件、全局 CLI（`npm i -g @deepseek-ai/dsh@<版本>`）、`compatibility.json` 既有豁免追加。第三方插件不升级。
7. **第三方插件怎么适配新版本？** 本插件不改动三方插件本身；它只为「原本已经为旧版本做过豁免」的键追加新版本。否则请更新三方插件或自行处理。
8. **我能跳过 CLI 或官方插件升级吗？** 能。配置里关 `includeCli` / `includeOfficialPlugins`，阶段 B 会跳过并在终验中剔除对应项。
9. **升级中断会不会把 DSH 弄坏？** 安装包校验不过或备份失败都不会开始安装；worker 静默安装失败会自动用备份还原并重启旧版；阶段 B 失败不会降级已升好的桌面端，且终验会如实标 `failed`。
10. **回滚会连带降级 CLI 和官方插件吗？** 不会。回滚只镜像还原桌面端安装目录。CLI 与官方插件是兼容旧版的同版本线，通常无需降级；如需降级可手动操作。
11. **数据存在哪？我想清理。** `%USERPROFILE%\.dsh\dsh-auto-upgrade\` 可整体删除（会重置配置/状态/日志/下载缓存，不影响已安装的 DSH）；备份在 `<backupRoot>\dsh-auto-upgrade-*` 可手动清理旧目录。
12. **`version/` 与 `scaffold/` 是什么？** 开发用：`version/` 存版本备份，`scaffold/` 存回归测试脚本；不参与运行时，也不会被打进安装包。
13. **为什么是 link 插件而不是 npm 包？** 本地维护、改完即生效、不需要发布；通过 profile 的 `link:` 依赖 + junction 接入。
14. **日志为什么只保留 200 行？** 状态文件要足够小以便每次写盘都原子替换；完整安装/回滚日志在备份目录，历史终验在 `history/`。

---

## 版本更新简介

| 版本 | 日期 | 一句话变更 |
|---|---|---|
| 1.1.0 | 2026-12-18 | 首个版本：自动检查 + 100% 全量自动安装 + 备份/回滚 + 重启后升级 CLI/官方插件并终验 |
| 1.1.0 | 2026-12-29 | GitHub Release 首次发布（v1.1.0），插件功能与行为同 2026-12-18 版一致 |

---

## 已知限制与安全说明

- **平台**：仅面向 Windows（PowerShell worker、robocopy、Authenticode、NSIS 静默安装）。
- **只认官方 stable feed**：feed 不可达时无法检查更新；私有源/自定义更新源请改 `feedUrl`，但格式需与 electron-updater 的 latest.yml 一致。
- **自动安装必须通过三重校验**：大小 + SHA512 + 签名主体。`signerMustContain` 默认 `DeepSeek`；若官方换了证书主体需同步调整，否则会校验失败。
- **阶段 B 依赖新桌面端自带的 dsh.cmd 与外部 npm 网络**：registry 不可达时 CLI 升级失败会被记为终验失败（桌面端本身不受影响）。
- **回滚只覆盖桌面端目录**：不还原 CLI、官方插件、也不还原 `compatibility.json` 的豁免追加与迭代记录追加。
- **不新增兼容性豁免**：只给既有键追加，避免绕过第三方插件的兼容性保护。
- **日志中可能出现本机路径/用户名**：分享日志前请自行脱敏；插件本身不收集、不上传任何数据（只有对官方 feed、npm registry 及 dsh 自带 pnpm 的网络访问）。
- **令牌/凭据**：插件不读取、不保存任何 API Key、Token 或密码。

---

## 目录结构

```
<插件目录>\
├─ package.json              插件清单（dsh.bundle.patch / dsh.client / exports）
├─ cordis.patch.yml          bundle patch：把插件 insert 进 profile（enabled/autoInstall 种子）
├─ LICENSE                   MIT
├─ README.md                 本文件
├─ 软件升级迭代记录.md        版本变更记录（含「下次改动模板」）
├─ lib\
│  ├─ index.js               服务端入口：Config schema、路由、AI 工具、apply
│  ├─ client.js              客户端 bundle（window.__ModuleLoader__.load，无构建）
│  ├─ pipeline.js            Engine：检查、等待空闲、下载、校验、备份、投递 worker、阶段 B、回滚、启动恢复
│  ├─ config.js              默认配置、校验、合并、原子保存
│  ├─ constants.js           常量、阶段表、路径（支持环境变量覆盖数据目录/profile 目录）
│  ├─ state.js               Store：state.json 持久化、日志环形缓冲、stage 更新
│  ├─ feed.js               stable.yml 解析（含折叠块标量）与拉取
│  ├─ semver.js              轻量 semver 比较
│  ├─ verify.js              文件大小/SHA512/Authenticode、读 PE 版本、读 app.asar 版本、npm 探测
│  ├─ download.js            流式下载（进度、重试、Abort）
│  ├─ backup.js              桌面端 robocopy /MIR 备份 + profile 快照
│  ├─ worker.js              WMI 脱离进程树投递安装/回滚 worker
│  ├─ session-watch.js       会话空闲探测（接入宿主服务）
│  ├─ stageb.js              阶段 B：官方插件/CLI 升级、既有豁免追加、终验、历史与迭代记录
│  └─ util.js                时间戳、命令执行（超时/逐行回调）等
├─ scripts\
│  ├─ upgrade-worker.ps1     安装 worker（纯 ASCII）
│  └─ rollback-worker.ps1    回滚 worker（纯 ASCII）
├─ scaffold\
│  └─ test_core.mjs          核心回归测试（25 项）
└─ version\
   └─ 20261218-v1.1.0\       本版本源码备份
```

运行时数据不在此目录：`~\.dsh\dsh-auto-upgrade\`、`<backupRoot>\dsh-auto-upgrade-*\`。

---

## 开发与回归测试

要求：Node.js ≥ 22（本机实测 v24.22.3）。测试不依赖 DSH 宿主，全部在系统临时目录里隔离运行。

```powershell
Set-Location <插件目录>

# 核心回归（25 项，当前全绿）
node scaffold\test_core.mjs

# 语法检查（每个模块）
Get-ChildItem lib\*.js | ForEach-Object { node --check $_.FullName }
```

测试覆盖：semver 比较、feed 折叠标量解析与灰度判定、配置补丁/落盘、状态持久化与日志上限、SHA512、「既有豁免追加」、迭代记录插入位置与去重、Engine 全流程各分支（最新/灰度/未配置灰度/不自动装/等待空闲/探测不可用/取消/手动忽略灰度/校验失败/下载取消/备份失败/worker 投递失败/复用已下载安装包/启动续跑阶段 B/阶段 B 版本不符/回滚拒绝/回滚投递）、客户端 bundle 加载与两个 slot 注册。

**开发约定**：

- 配置改动一律走 `Engine.updateConfig(patch)` 即时落盘；界面状态全部来自 `/info`，不要另造状态源。
- 修改 worker 脚本保持纯 ASCII（PowerShell 5.1 读非 ASCII 脚本易乱码）。
- 新增阶段时同步更新 `constants.js` 的 `STAGES`、`ACTIVE_STAGES`、本 README 的阶段表、客户端阶段显示，并补回归用例。
- 改版本号三处同步：`package.json`、`lib/constants.js` 的 `PLUGIN_VERSION`、`软件升级迭代记录.md` 最新段；并把相关文件备份到 `version\<日期>-v<版本>\`。

---

## 贡献与许可

- 作者：duma520
- 许可：MIT（见 `LICENSE`）
- 源码仓库：<https://github.com/duma520/dsh-auto-upgrade>（GitHub Release 提供整合 zip：插件本体 + README + INSTALL.txt + 避坑指南 + 迭代记录 + LICENSE；zip 不含 `scaffold/` 与 `version/`）
- 插件清单带 `private: true`，不发布到 npm；安装一律走「解压 zip + profile link」或本地源码目录 link。
- 问题反馈：<https://github.com/duma520/dsh-auto-upgrade/issues>
