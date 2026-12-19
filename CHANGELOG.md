# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。完整提交历史见 [GitHub](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code/commits/main)。

## 1.2.2

**修复（spec 028）**

- **修复：在 DSH 插件页切换插件激活状态 / 保存设置后，VS Code 窗口无响应（需重启窗口）**：
  `dsh-vscode-keys` 客户端此前在 DSH 快捷键目录的**同步通知回调里退订并重新订阅**
  （`refreshDshIndex()` 内先 `clearIndexSubs()` 再 `subscribe()`，同时做全表扫描与状态上报）。
  切换插件激活状态 / 保存设置会让 DSH 重新注册一批命令并连续发布目录，通知期间改订阅集合
  造成重入风暴，窗口渲染线程被占住并弹出「窗口未响应」。现订阅只在握手 / 重新启用时安装
  一次（幂等），目录通知里只重建索引并回报状态，不再退订/重订。
- **修复：关闭 `dshPanel.forwardVSCodeKeys` 后设置不即时生效**：宿主此前只在开启时才回
  `keys-ack`，已加载的页面会一直保留旧转发表与目录订阅（表现为「关闭后切插件仍卡，
  重启 VS Code 才不卡」）。现关闭时也下发 `keys-ack{enabled:false}`，页面立即停用并
  释放订阅；重新开启时恢复握手与转发（无需重启窗口）。旧宿主 / 旧客户端的回执缺少
  `enabled` 字段时按开启处理，保持兼容。

## 1.2.1

**修复（dsh 0.3.0-rc 兼容）**

- **修复：dsh 0.3.0 下面板白屏级 `forbidden`**：新版 dsh 的浏览器信任围栏会拒绝
  `Sec-Fetch-Site: cross-site` 的请求，而 webview 里的 dsh 页面恰好以跨站 iframe 加载，
  代理原样透传该头导致 dsh 返回 403 `forbidden`——现认证代理在 HTTP 与 WebSocket
  两条转发路径上剥离该站点元数据头（`Host`/`Cookie` 注入与授权校验不变，dsh 安全机制
  **保持开启**）。dsh 浏览器中手动打开不受影响，与修复前行为一致。
- **升级动作**：无；已安装 1.2.0 的用户升级后重载面板窗口即可。

## 1.2.0

**忠实窗口（面板）**

- **对话里的「文件名:行号」链接直接跳转到该行**（spec 025）：点击 `src/a.ts:12`、`src/a.ts#L12`
  甚至裸文件名 `package.json:348` 形式的链接，在 VS Code 打开文件并**选中该行**；带行号的链接
  一律不打开 diff（即使配置为 `diffAndOpen`），失败时按无行号降级并给出状态栏出路。
  **顺带修复**：裸文件名 `文件名:行号` 链接此前被误判成 URL scheme，点击会让**面板白屏**
  （只能点刷新恢复）——现被正确接管。
- **轮尾「已编辑 N 个文件」卡片点击 → VS Code 打开本轮 diff**（spec 026）：点文件行打开
  **该文件的本轮并排 diff**，点卡片头部打开**第一个文件**的（对齐 DSH `openReview(0)` 语义）；
  任何模式下都接管（`workspaceFileLinkAction = off` 除外），**按住 `Ctrl`/`Cmd` 点击保持 DSH
  右侧栏原生 review**（逃生口），折叠按钮与 hover 预览不受影响。轮级数据插件
  `dsh-vscode-changes` 改为随文件链接接管常装（旧版仅 `diffAndOpen` 模式安装）；
  拿不到会话/轮坐标时不猜轮次，降级 git 对比。
- **轮级 diff 覆盖 shell 直接改动**（spec 026）：脚本 / `sed` / `mv` 改的文件此前取不到轮级
  两侧全文、只能退回「与 HEAD 的差异」；现在扩展会用 DSH **轮开始/结束的 git 快照**
  （`summary.snapshot` 的 tree id）从仓库对象库还原两侧全文，与 DSH 侧栏的轮次修改
  **同源同质**（标题仍是「第 N 轮」）；仅快照缺失（无 git 的仓库 / dsh 重启过）才继续降级。
- **修复：未跟踪新文件的 diff 降级**（spec 026）：`git diff HEAD` 不比较未跟踪文件，
  **新增未提交**的文件此前被误判「与 HEAD 无差异」而只打开原文件——现识别为新增，
  给出「空 vs 当前」的完整新增 diff；二进制新文件仍直接普通打开（不会开出乱码 diff）；
  轮级与 HEAD 对比**都**失败时状态栏明确说明原因（不再静默打开原文件）。
- **升级动作**：内置插件 `dsh-vscode-file-links` 0.2.9 → 0.4.0、`dsh-vscode-changes`
  0.2.7 → 0.2.8；安装后按提示**重启 dsh web** 生效。

**测试**

- 全量 **27 套 / 1689 项断言**：`file-link-client-sim` 65→94、`file-link-bridge` 38→58、
  `workspace-file-link` 98→136、`file-link-diff` 141→161、`dsh-changes-plugin` 63→67；
  新增 spec 025/026 三件套，测试地图同步。

## 1.1.3

**界面（中英双语，spec 023）**

- **扩展文案按环境双语显示**：VS Code 显示语言是中文（`zh-cn` / `zh-tw` / `zh-Hans`…）就显示中文，
  **其它语言环境一律显示英文**；中文文案与历史版本逐字节一致（既有中文断言零回归）。运行时文案
  （通知、状态栏、面板工具条与错误页、QuickPick、输出面板）在调用点双语并列
  （`tr('中文', 'English', vars)`，`{name}` 占位）；清单文案（13 个命令标题 + 31 个设置项的描述/枚举说明 +
  扩展描述，共 59 键）走 VS Code 原生 manifest nls：`package.nls.json`（英文，非中文 locale 兜底）+
  `package.nls.zh.json`（中文，`zh-*` 逐级回退命中）。**已知取舍**：F5 开发调试（devMode）下清单只读
  `package.nls.json`，即显示英文。
- **新增设置 `dshPanel.locale`**（`auto|zh|en`，默认 `auto`）：`auto` 跟随 VS Code 显示语言，`zh` / `en`
  强制单语；配置变更后下一条提示即生效。只影响本扩展自己的文案，**不改 DSH 页面语言**（不注入、不碰 DOM）。
- **配套插件失败原因机器码化**：`dsh-vscode-workspace` 上报新增可选字段 `reasonCode`
  （`ready-timeout` / `unknown-error` / `contract-mismatch`），宿主按当前语言本地化显示；旧插件不带码、
  或码不在白名单时原样透传 `reason`（回退路径），新旧交叉都能用、提示不丢。中继按白名单转发该字段，
  不给页面自定义宿主提示的机会。
- **保持语言稳定的部分（按数据格式处理）**：与 Copilot/DSH 之间**读回匹配**的序列化标记
  （`用户：`、`助手：`、`【文件引用】`、`【Copilot 记忆】`、`【Copilot 其他模型回答】`）与配置**取值**不翻译——
  语言失配会直接打断 Copilot 桥接；转录里的 ⏳ 产地标记改为「写入按当前语言、读取中英都认」，
  切换语言或读历史消息都不会失配（剥不掉占位前缀 / 找不到 DSH 回答的边界）。
- **防回归**：新增 `test/bilingual-ui.test.js`（语言判定、`tr` 语义与缺英文回退、面板 HTML 双语、
  三处静态守卫、产地标记跨语言回读、失败提示本地化、新文件不被 `.vscodeignore` 挡掉）+
  `test/lib/js-scan.js` 词法守卫：**新代码不得出现未包 `tr(` 的中文字面量**，`tr(` 形态（两参字面量、
  英文侧无中文）由守卫强制。

**忠实窗口（面板）**

- **桌面版装在自定义目录（如 `E:\DSH`）时也能识别（Issue #29，同步上游）**：官网 Windows 桌面版装在
  不含产品名的自定义目录时，扩展探测不到内置 CLI、面板报「未检测到 DeepSeek Harness」。根因是
  `reg query … /f … /d` 只打印「数据命中」的值行——默认安装路径本身含 "DeepSeek Harness" 所以从没暴露。
  现在先按搜索输出取出命中的卸载项**子键**，再逐个子键读**全部值**（`InstallLocation` 优先，缺失时从
  `DisplayIcon` / `UninstallString` 反推目录），并展开 `%ProgramFiles%` 类环境变量；旧解析保留兜底，
  默认目录兜底不变。`probeDesktopDshCli` 增加 `run` / `exists` / `env` / `force` 测试注入口。
- **配套插件不再被 `dsh plugin` 命令静默清掉（Issue #31，同步上游）**：内置插件此前只写 profile 的
  `node_modules`、不在 `dependencies` 里，pnpm（`dsh plugin add/install` 底层）会把它们当 extraneous
  移进 `node_modules/.ignored`——dsh 启动静默跳过，文件链接、剪贴板中继、`window.open` 桥全部悄悄失效。
  现在插件同时写 `profiles/web/vendor/<name>` 并声明 `"<name>": "file:./vendor/<name>"`（pnpm 视为正常
  依赖保留并链接回 `node_modules`）；每次准备面板检查两侧，缺失或版本不符立即重建（自愈）；发生
  安装/修复且 dsh 已在运行时经 `notifyDshPluginsChanged()` 提示「重启 dsh web」并点名「可能被 dsh plugin
  命令清理过」，不再静默降级。**范围按本地约定扩大**：走本地通用 `ensureBundledPlugin` 的全部内置插件
  （剪贴板 / 文件链接 / 外链 / 布局 / 工作区 / 快捷键 / 变更对比）统一获得该机制，`dsh-drop-caret`
  的 npm 安装链路不变。
- **文件链接同时接管 `<a href>` 本地路径（Issue #32，同步上游）**：`dsh-vscode-file-links`
  0.2.8 → 0.2.9——除既有 `button.fileLink` 外，也接管普通 `<a href>` 形式的本地路径链接（相对路径、
  `./` 前缀、盘符绝对路径）；外部链接、`#锚点`、`mailto:` / `file:` / `javascript:` 等 scheme、带修饰键
  的点击一律不接管；宿主回执拒绝（不在工作区内）时回放原始点击，默认行为不变。**本地增强**：anchor
  点击在 diff 模式下同样携带点击所属轮坐标（取不到轮标记则不带，与 button 分支同一套 013 语义）。
- **Issue #32 核查结论（同步上游）**：报告声称的根因（路径含分隔符时 DSH 不渲染 `button.fileLink`）在
  DSH 0.2.2-rc.1 / rc.4 上均无法复现（链接均正常渲染、插件与宿主对分隔符路径也能正常解析），症状更可能
  与 #31 的配套插件被清理有关——本版两项加固共同覆盖这些失败路径。

**测试**

- 新增 `bundled-plugin-vendor`（33 项）：三个插件 vendor/node_modules 双份落盘、`file:` 依赖声明、
  `.ignored` 式清理后自愈、双缺失时从扩展内置文件重建、幂等；
- `desktop-app-support` 37 → 62 项（Issue #29：自定义目录复现、子键提取与逐条读取、
  `DisplayIcon` / `UninstallString` 兜底、含空格子键加引号、`REG_EXPAND_SZ` 展开、注入式 probe 命中）；
- `file-link-client-sim` 56 → 65 项（anchor 接管含分隔符/盘符绝对路径/内部子节点、外部链接/锚点/
  非本地 scheme/修饰键不接管、回执失败回放）；
- `workspace-file-link` 94 → 98 项（vendored 布局、依赖声明、双侧清理后重建）；`workspace-pin`
  73 → 74 项、`dsh-sidebar` 196 → 197 项、`external-link-open` 51 → 52 项——四处旧「不写 dependencies」
  断言改为新契约（`file:./vendor/<name>` + vendor 副本落盘）；
- `npm test` **24 套 / 1353 项断言**全绿（合并前 23 套 / 1279 项；`TMPDIR=/tmp` 环境）。

**打包**

- **三档打包脚本 `scripts/package.js`**：`npm run package:debug`（调试版 `X.Y.Z-dev.N`，N 取 `out/` 里
  同 base 同族最大值 +1，每次重打包自动递增）/ `npm run package:rc`（候选/预览版 `X.Y.Z-rc.N`）/
  `npm run package`（= `package:release`，正式版 `X.Y.Z`；package.json 带预发布会被拒绝并提示先定稿）。
  **候选版可传显式基版本**：`npm run package:rc -- 1.1.3` 不改 `package.json` 就能为下一版打 rc 包
  （N 仍按 `out/` 里同 base 同族递增，与当前版本不同时打印 ℹ️ 说明；release 不收该参数，版本必须先
  写进 `package.json`）。**预防性警告**：debug/rc 打包前查 `git tag -l vX.Y.Z`，基版本已有正式 tag
  就打印 ⚠️ 说明「再打预发布会低于已发布版本」并指路 `npm run package:rc -- <下一版>`（只警告不拦截，
  没装 git / 非 git 仓库时不打扰）。产物默认进 `out/`（`.gitignore` 与 `.vscodeignore` 均已忽略，历史 vsix 不会打进新包）；
  脚本只在打包期间临时改写 `version`，**无论成败都逐字节恢复**；预发布包不打 tag、不进 Release；
  只读 HOME / 只读 tmpdir 的沙箱里 npx 缓存自动兜底到可写目录。配套 `test/packaging.test.js`（54 断言）。

**文档**

- 记录同步上游 fork 仓库的强制流程（CONVENTIONS 9.1 + AGENTS 6）：先试合并探冲突，逐块对比并
  **罗列全部异同点**——新增、重复（**本地实现更好就按本仓库的来**，写明取舍理由）、移除/改写、
  冲突处理方向；**合并范围经开发者确认后才执行，不得自动合并**。

**同步说明（fork 约定，见 CONVENTIONS 9.1）**

- 合并上游 `main` 的 2 个提交（`0e5f56b` Issue #29、`1ff63be` Issue #31/#32）。版本号与 tag 不跟随：
  上游标为 v1.1.2 / v1.1.3 的小节内容全部并入本节，本地 `package.json` 保持 1.1.2（发版另行确认）。
- 重复功能保留本地实现：插件安装保留本地通用 `ensureBundledPlugin` 骨架并接入上游 vendor 机制
  （上游的 5 参专用版未采纳）；重启提示走本地 `notifyDshPluginsChanged()`（文案吸收上游新增信息）；
  e2e 会话游标保留本地 dsh 0.2.2 新语义（省略 `throughSeq` 直读 `cursor`），未采纳上游的越界探测写法；
  插件版本线保留本地（0.2.9，不回到上游 0.2.0）。

## 1.1.2

**Copilot 桥接（修复）**

- **dsh 0.2.2 上历史回放不再失败**：桥接靠 `session/page` 拉历史做流式回写，旧实现是
  「故意越界 → 从报错文案里解析游标」，依赖 dsh 的 `past cursor N`；0.2.2 把文案改成
  `session history cut N exceeds M`，解析失配后 `fetchSessionHistory` 抛错，Copilot 侧表现为
  「读取 DSH 任务状态失败」（另一条回放路径则静默返回）。
  现在三层获取：① 新语义（0.2.2+：省略 `throughSeq` = 到最新游标的尾部一页，直接读
  `{cursor, records, hasMore}`，不再用错误文案做控制流）；② 旧语义回退（越界探测，两代文案都认）；
  ③ 老版本兜底（`session.history`）。旧 dsh 行为完全不变。
- 新增调试留痕：开启 `dshPanel.debugLogToFile` 后，每个会话记录
  `[history] path=page-tail|page-probe|legacy sid=… cursor=… n=…`（同会话同路径只写一条）。
- 规格：[022-session-cursor](docs/sdd/specs/022-session-cursor/spec.md)；
  测试：新增 `session-history` 21 项；`npm test` 23 套 / 1279 项、`npm run test:all`
  （真实 dsh 0.2.2，含 e2e）24 套 / 1279 项全绿 —— e2e 的 `session/page` 步骤此前必红，已转绿。

**文档**

- 宪法第一条补充：为了插件的易用性，内置插件可以调用 DSH 公开客户端服务（如
  `uiWorkspace.openWorkspace`、`layout.toggleSidebar`）响应用户操作，但不得改 DOM；其余要求不变。

**校验**

- 实机日志（`1.1.2-dev.1`）：`[history] path=page-tail sid=… cursor=3 n=4` —— 新语义链路生效。

## 1.1.1

**侧栏裁剪（修复，需重启 dsh web）**

- **窄面板里的侧栏裁剪不再切对话区、不再来回闪**：dsh 0.2.2 起 `<768px` 是抽屉态
  （侧栏变浮层、grid 首轨 0、收起只 `translate(-100%)`）。旧口径按「侧栏矩形宽」裁剪会在抽屉态
  切掉对话区左侧，并让裁剪量反过来改变 DSH 视口、跨 768 断点形成 2-周期振荡（实测 488–711px 持续闪烁）。
  现在：抽屉态恒不裁剪，顶部按钮/命令改为转调 DSH 原生 `ctx.layout.toggleSidebar()`；
  测量口径改为 frame 的 grid 首轨道（导轨 56 / 展开 264–420 / 抽屉 0），不可解析才回退矩形。
- **手动「显示/隐藏」在拉宽/拖动后保持**：此前页面内的覆盖态只在构建时注入，手动选择会被下一次
  resize 的 auto 重算冲掉（抽屉态拉宽必现）；现在手动切换会同步覆盖态，抽屉态点击也写入覆盖。
- **缩放比例改为实测配对**：`crop = round((轨道+余量) × 实测比例)`，比例只在 `request-layout`
  应答且面板宽未变时采信（拖动中的自发上报作废），字号变化重校；量不到/越界回退 1。
  修掉非 1 倍字号下的残留侧栏条/多切内容，以及拖动期的假比例（实机日志曾出现 0.88–1.35）。
- auto 策略的隐藏重算改为 150ms 尾沿去抖（拖动跨 1024 断点只翻一次）。
- 配套插件 `dsh-vscode-layout` 0.1.1 → 0.3.0；装包后请点面板顶部「重启 dsh web」生效。

**侧栏诊断（新增；落盘默认关闭）**

- 新增命令「DeepSeek Harness: 导出 DSH 侧栏诊断」：页面侧 + 面板侧两侧时间线写入输出面板
  「DeepSeek Harness」（含 `ratio/rect/clip`、`ovr/skipped`、窗口缩放与字号）；抖动风暴
  （1 秒内折叠/抽屉态翻转 ≥7 次）自动取证并在状态栏提示一次。
- 新增设置 `dshPanel.debugLogToFile`（默认 `false`）：把同一份诊断与事件流
  （`layout/recompute/hidden/resize` 等；1 秒一包、单包 ≤200 条）追加到扩展的全局存储目录
  `<globalStorage>/logs/dsh-vscode-debug.log`，超过 2MB 轮转为 `.log.1`；写前脱敏
  （不含 token/对话内容）；从旧版本升级会把 `~/.dsh-debug` 的历史日志复制一次。
  **关闭时零额外开销**（不建队列、不起定时器、不发消息）。
  命令「DeepSeek Harness: 打开调试日志」直接打开该文件。
- 规格：[015](docs/sdd/specs/015-drawer-sidebar-crop/spec.md)、[016](docs/sdd/specs/016-sidebar-flicker-diagnostics/spec.md)、
  [017](docs/sdd/specs/017-drawer-manual-override/spec.md)、[018](docs/sdd/specs/018-debug-log-file/spec.md)、
  [019](docs/sdd/specs/019-trace-auto-file/spec.md)、[020](docs/sdd/specs/020-ratio-pairing/spec.md)、
  [021](docs/sdd/specs/021-debug-log-location/spec.md)。
- 测试：`dsh-sidebar` 61 → 196；`npm test` 22 套 / 1258 项断言全绿。

## 1.1.0

**外部链接（新增）**

- **面板里「点了没反应」的外链，现在能按设置用系统浏览器或 VS Code 内置浏览器打开**：
  VS Code webview 的 sandbox 没有 `allow-popups`，DSH 页面里的 `<a target="_blank">`、中键、
  Ctrl/Cmd/Shift+点击都不经过 `window.open`，默认动作被静默拦掉。内置插件
  `dsh-vscode-open-external` 0.1.0 → 0.2.0 在页面内补了一层 click/auxclick 桥：只识别
  **新窗口/新标签意图**，经 webview 中继交给宿主；DSH 自己 `preventDefault()` 的点击
  （聊天「在侧栏打开」）仍然让位，`target="_self"` / 同源 / `#hash` / download / 非 http(s)
  一律不碰。登录 `about:blank` 授权页仍固定走系统浏览器。
- 新增设置 `dshPanel.externalLinkAction`（默认 `systemBrowser`）：
  `systemBrowser` 系统默认浏览器（Remote-SSH / WSL 下由客户端打开）/
  `vscodeBrowser` VS Code 内置浏览器（`simpleBrowser.show`，命令不可用时状态栏提示并回退系统浏览器）/
  `off` 只关 `<a>` 点击桥（`window.open` 登录/新标签链路不变）。
  修改设置即时生效，不重载 iframe；`dshPanel.installOpenExternalPlugin=false` 仍是安装级总开关。
- 兼容：旧插件缺 `externalLinks` → 点击桥不启用；新插件发 `kind=login/popup/link`，
  旧宿主忽略后仍按系统浏览器处理；独立浏览器打开 DSH 时插件完全不介入。
- 配套插件升级：`dsh-vscode-open-external` 0.1.0 → 0.2.0。装包后请点面板顶部的
  「重启 dsh web」使其生效。
- 规格：[014-external-link-open](docs/sdd/specs/014-external-link-open/spec.md)；
  测试：`open-external-plugin` 43 → 107、新增 `external-link-open` 51；
  `npm test` 22 套 / 1123 项断言全绿。

**文件链接（修复）**

- **点先前轮次的文件链接不再展示最新一轮的变更**：在已有会话里继续提问、再次编辑文件时，
  点早先消息里的文件链接，打开的却是「本会话最后一次改动」（往往就是最新一轮）的并排 diff、
  标题也写最新轮次——点的不是这轮，看的也不是这轮。现在轮坐标只认**点击所属轮**一个语义：
  拿不到轮标记就按规格 005 的三级降级走（与 HEAD 对比 → 普通打开），`latest` 跨轮出口全关
  （页面插件不发、中继不透传、宿主净化拒绝、DSH 路由 `turn=latest` 返回 400），
  任何路径都不可能再展示别的轮的内容冒充点击所属轮。
- 规格：[013-no-cross-turn-diff](docs/sdd/specs/013-no-cross-turn-diff/spec.md)
  （取代 [011](docs/sdd/specs/011-dsh-cwd-and-latest-turn/spec.md) 的 AC-4/AC-5/AC-7；
  011 的相对路径按 DSH cwd 解析与诊断日志 `__dshVscodeFileLinks.log()` 不受影响）。
- 配套插件升级：`dsh-vscode-file-links` 0.2.7 → 0.2.8、`dsh-vscode-changes` 0.2.6 → 0.2.7。
  装包后请点面板顶部的「重启 dsh web」使其生效。
- 测试：`file-link-client-sim` 56、`file-link-diff` 141、`workspace-file-link` 94、
  `dsh-changes-plugin` 63（先红后绿）；`npm test` 21 套 / 1008 项断言、
  `npm run test:all` 22 套 / 1008 项（含真实 dsh e2e）全绿。

**内部（同步上游）**

- **内置剪贴板插件改为真实文件分发**：`dsh-webview-clipboard` 源码移到
  `dsh-plugins/dsh-webview-clipboard/`（与 file-links / open-external 等内置插件一致），
  不再由扩展内模板字面量生成——消除正则反斜杠被模板转义的隐患，插件可单独语法检查；
  中继协议与行为不变（原生 → 宿主 `vscode.env.clipboard` → `execCommand` 三级回退，见规格 007）。

## 1.0.7

**文件链接（修复）**

- **DSH 改到工作区外的文件也能在 VS Code 里看变更**：此前 `workspaceFileLinkAction=diffAndOpen` 时，目标不在当前 VS Code 打开的工作区里（或文件已在本轮被删除）会直接回落到 DSH 侧栏——宿主先做「工作区内且 `stat` 成功」的解析，失败后就没再问轮级数据。现在解析失败时会用链接里的**原始路径**去 `dsh-vscode-changes` 的轮级路由取两侧全文，命中即在 VS Code 打开「第 N 轮」并排 diff，DSH 侧栏不再打开。
- **不扩大读盘边界**：这条新链路不 `stat`、不读本地文件、不跑 git（不走「与 HEAD 的差异」）、不在资源管理器定位，两侧内容全部来自 DSH 自己的会话记录，因此 001 的「工作区内才定位/打开」边界保持不变；`revealAndOpen` / `revealOnly` 仍只接管工作区内目标。
- **失败照旧可见**：取不到记录（该轮没改、会话已释放、插件未重启、二进制/超 1 MiB、超时）时仍交给 DSH 侧栏，并在状态栏说明原因与下一步（如「重启 dsh web」）；非 diff 模式点工作区外链接时提示可切到 `diffAndOpen`。
- 顺带修好两个次生现象：本轮**删除**的文件（文件已不存在）现在也能看删除 diff；DSH 当前工作区与 VS Code 文件夹不一致时，整场对话的链接不再全退化到 DSH 侧栏。
- `dsh-vscode-changes` 0.2.3 → 0.2.6（路径候选归一 + `turn=latest` + 清单外文件按自捕获记录兜底）、`dsh-vscode-file-links` 0.2.5 → 0.2.7（上报会话 cwd、无轮标记时带 `latest`、诊断日志含失败原因码）。装包后请点面板顶部「重启 dsh web」使其生效。

**路径匹配（修复）**

- **相对链接按 DSH 的工作区解析**：`src/a.ts` 这类相对链接以前是对 VS Code 文件夹逐个拼——DSH 工作区与 VS Code 文件夹不一致时会定位/打开**同名的另一个文件**。现在客户端随点击上报 DSH 会话的 `cwd`（读 `sessions.list`），宿主只按它拼；拿不到 cwd（老版 dsh / 会话未就绪）才退回旧的多根尝试。
- **老会话、旧轮次不再一律退到 DSH 侧栏**：历史消息常常没有轮标记（`data-chat-turn`），以前直接不带坐标 → `ok:false`。现在改发 `change = {sessionId, latest:true}`，由 `dsh-vscode-changes` 在该会话的**已记录清单**里找「这个文件最后一次被改动」的轮并回两侧全文；标题写实际轮次，状态栏明说「已展示本会话最近一次改动（第 N 轮）」。该轮没改过时也会自动再试一次。
- 工作区外取数的尝试链改为「写法（原文 / 去行号 / 按 cwd 绝对化）× 坐标（点击所属轮 / latest）」，`no-change` / `no-record` / `no-text` 都会继续换下一种，其余失败不白跑。
- **工作区外文件不再一律匹配不到**：DSH 的 `workspace/changes` 清单只统计「工作区变更」，工作区外目标常常不在里面，以前直接判 `matched:false` → DSH 侧栏。现在匹配不到清单时会按本插件**自捕获的记录**（`fs/write-intent` 存的两侧全文）再匹配一次；`ctx.fs.processPath` 对工作区外目标报错时也退回工具给的绝对路径，仍能捕获。
- **失败原因可见**：`reveal-result` 带上短原因码（`no-coord` / `no-record` / `no-text` / `unavailable` …），页面日志 `__dshVscodeFileLinks.log()` 每一条都能看到 `result` 与 `reason`，不用再猜断在哪。
- **Windows 反斜杠绝对路径**：链接/变更记录里的 `D:\a\b`、`\\server\share` 此前被当成相对路径拼到工作区根下，导致 Windows 上文件链接与轮级 diff 匹配不到；现在先归一化再判定绝对路径（`extension.js` 与 `dsh-vscode-changes` 同步修正）。

**新增配置**

- `dshPanel.outOfWorkspaceFileAccess`（默认 `false`）：是否把**工作区外**文件也交给 VS Code。
  背景：轮级变更记录只在 DSH 进程内存里，`dsh web` 重启后旧轮次就没了（DSH 自己的 `workspaceChanges` 同样如此），
  而工作区外文件没有 P0/L0 兜底 → 只能退回 DSH 侧栏（日志里原因码是 `released`）。
  开启后按「轮级 → 与 git `HEAD` 的差异 → 直接打开」降级（`revealOnly` 只定位）；
  关闭时（默认）不会对工作区外路径 `stat`/跑 git，状态栏会说明原因并给出这个开关。

**排障**

- 面板 DevTools 里可查 `__dshVscodeFileLinks.log()`：最近 20 次点击的 `{path, cwd, change, result}`（环形缓冲、不写磁盘、不含文件内容）；`.clear()` 可清空。`cwd` 为空、`result: 'failed'` / `'timeout'` 分别指向不同的断点。

**测试**

- `test/file-link-diff.test.js` 74 → 138 项：新增工作区外链路、`latest` 坐标直达与自动重试、`absoluteFromCwd`、cwd 绝对候选、不可用不重试、失败回执带 reason；opt-in 兜底的默认关闭/开启两条路径。
- `test/dsh-changes-plugin.test.js` 45 → 64 项：新增 `turn=latest`（命中最新改动 / 未改动 `matched:false` / 未知会话 404 / 参数校验）、不同路径写法互命中、清单外文件按自捕获记录兜底、`processPath` 报错时退回绝对路径。
- `test/file-link-client-sim.test.js` 46 → 56 项：无轮标记改发 `latest`、cwd 上报与缺失、诊断日志与失败原因码。
- `test/workspace-file-link.test.js` 85 → 93 项：cwd 基准解析、cwd 为空/非法退回旧解析、中继透传 `cwd` / `latest` / 失败 `reason`。
- 规格：[010-out-of-workspace-file-link](docs/sdd/specs/010-out-of-workspace-file-link/spec.md) · [011-dsh-cwd-and-latest-turn](docs/sdd/specs/011-dsh-cwd-and-latest-turn/spec.md) · [012-out-of-workspace-opt-in](docs/sdd/specs/012-out-of-workspace-opt-in/spec.md)。

## 1.0.6

**面板内快捷键（新增）**

- **面板里终于能用 VS Code 快捷键了**：焦点在 DSH 页面里时，`keydown` 只落在跨源 iframe 内、不会冒泡给 VS Code（[microsoft/vscode#65452](https://github.com/microsoft/vscode/issues/65452)），`Ctrl/Cmd+Shift+P`、`Ctrl/Cmd+P` 等一律失效。新增内置插件 `dsh-vscode-keys`：页面侧识别 13 个**工作台级**组合（命令面板、快速打开、资源管理器、侧栏/面板开关、源代码管理、扩展、调试、设置、全局搜索、终端、打开文件、F1），经 webview 中继交给宿主 `executeCommand` 执行。
- **与 DSH 零冲突**：每次按键前读 DSH 自己的键位目录（`ctx.shortcuts.catalog` / `fixedCatalog`，含用户改绑后的结果），命中即让位——`Ctrl/Cmd+Shift+F` 仍是 DSH 的 fork 会话、`Ctrl/Cmd+\`` 仍是 DSH 的终端；在 DSH 快捷键面板（`Ctrl/Cmd+/`）改绑后让位判定立即跟随，不需重启。
- **F6 交还焦点（默认开启）**：交还后可用任意自定义键位与两段式快捷键；办完事点一下面板即回到 DSH。
- **可见、可改**：命令 `DeepSeek Harness: 查看快捷键转发` 列出「生效中 / 已禁用 / 因 DSH 占用而让位」三类清单，并可直接添加/禁用（写入用户设置，立即生效）或复制为 Markdown。新增 `dshPanel.forwardVSCodeKeys`（默认 `true`）、`dshPanel.forwardKeybindings`、`dshPanel.focusReleaseKey`。
- **从编辑器跳回输入框**：新增命令 `dshPanel.focusInput`（默认 `Ctrl+Shift+J`，macOS `⇧⌘J`）：面板未打开时先打开，再把光标直接放进 DSH 输入框（光标停在草稿末尾）；与 `F6` 一出一进。默认键位避开会与 Linux 桌面「显示桌面」冲突的 `Ctrl+Alt+D`，也不带 `Alt`（带 Alt 的组合在终端里会被当 AltGr 字符输入、进不到 workbench）。`dshPanel.focusInputEnabled=false` 可让该键位彻底失效（不占用你的组合，命令仍可调用）；换组合请在「键盘快捷方式」里搜 `dshPanel.focusInput`（VS Code 不支持扩展动态注册键位）。页面侧优先 `conversation.input.for(ctx).focus()`，不可用时按 composer 区域的输入控件回退，都失败则状态栏提示（不静默）。
- **面板没打开时也能一键到位**：面板未打开时按 `<视图 id>.focus` → `workbench.view.extension.<容器 id>` → `getCommands()` 探测 这个顺序尝试，并以「视图真的解析出来」作为成功信号；**不使用 `workbench.action.openView`**（它弹的是视图选择器）。仍失败时提示里列出实际尝试过的命令 id，便于定位环境差异。刚创建的 webview 会等一拍（250ms）并无回执时重试一次。
- **不抢 DSH 弹窗里的按键**：DSH 的快捷键设置（按键录制）、审批等弹窗打开时插件完全不接管键盘（`dsh-vscode-keys` 0.2.0），否则录制 `Ctrl+Shift+,` 这类键会被转发走。
- **排障接口**：面板 DevTools 里 `__dshVscodeKeys.status()` / `.bindings()` / `.owner('Comma|1|0|0|1')` / `.rows()` / `.prefs()` / `.refresh()` 可查看「我们认定的 DSH 键位」、DSH 实际绑定与持久化原文（`dsh.keybindings.v1`），便于确认「到底有没有让位」。
- 不支持两段式（`ctrl+k ctrl+s`），也不读用户 `keybindings.json`（Remote 下文件在客户端、扩展在服务端）；配置里的非法条目逐条忽略并一次性提示；命令不存在时状态栏提示一次并指出检查位置。

**忠实窗口（面板）**

- **修复面板内 DSH「复制」按钮无法复制**：代码块、消息操作条、JSON 复制都走 `navigator.clipboard.writeText`，而 VS Code 的权限策略会拒绝 webview 内层跨源 iframe（[microsoft/vscode#182642](https://github.com/microsoft/vscode/issues/182642)）；DSH 捕获失败后直接返回、不再回退，表现为「点了复制没反应」。内置插件 `dsh-webview-clipboard` 升级到 0.3.0（全平台生效）：包装 `writeText`，按「原生 → 宿主 `vscode.env.clipboard` → `execCommand`」三级回退，只在面板内嵌时接管，系统浏览器直开 DSH 行为不变。
- 复制失败不再静默：宿主写剪贴板抛错或文本超过 1 MiB 时，状态栏提示一次并给出「选中文本后按 Ctrl+C（⌘C）」的出路。
- 旧的 macOS ⌘C/⌘V/⌘X 快捷键修复保留，两套能力共存。
- **同步上游能力：官网 Windows 桌面版启动**：自动从注册表/常见默认目录定位桌面版内置 CLI，按 `dshPanel.dshCommand` → 桌面版 CLI → `npx` 的顺序启动，不需要 PATH / npm / Node；桌面版起的实例仍是 web profile，会话与凭据共享。
- **同步上游能力：Remote-SSH / Dev Containers 受管认证代理**：真远程下按「`dshPanel.url` 是否回环」判定代理可用，面板经 `asExternalUri` 转发加载；远程模式只放行已转发 authority 的请求，扩展自身请求带一次性密钥头。新增 `dshPanel.remoteAuthProxy`（默认 `true`），多用户共享服务器建议关闭。
- **同步上游能力：远端面板用本机浏览器登录 DeepSeek 账号**：新增内置插件 `dsh-vscode-open-external`，接管 DSH 页面的 `window.open`，把授权链接交给 `vscode.env.openExternal` 在客户端（WSL/Remote 下即本机）浏览器打开；只转交 http(s) 链接，仅握手后接管，新增 `dshPanel.installOpenExternalPlugin`（默认 `true`）。

**测试**

- 新增 `test/key-bridge.test.js`（96 项）：`normalizeCombo` 三平台展开与 chord/无修饰键拒绝、配置逐条校验与 64 条上限、默认表合并与禁用、`vm` 真跑中继（`keys-ack`、gesture 白名单、F6 交还焦点、配置热更新、`focus-input` 链路）、宿主只按自己的表执行命令与失败提示只一次、`requestInputFocus` 回执/超时/抢占、面板未打开时的打开兜底与可操作提示、贡献点与 `setContext` 同步。
- 新增 `test/key-bridge-client.test.js`（55 项）：插件客户端仿真（未握手不介入、只上报物理键事实、DSH 目录让位与订阅跟随、降级仍转发、DSH 弹窗内不抢键、排障 API、`focus-input` 服务→DOM→失败三级、IME/长按/页面已处理不拦、独立浏览器不介入）。
- 同步上游测试：新增 `desktop-app-support`、`remote-auth-proxy`、`open-external-plugin` 三套，重写 `remote-mode` 断言。
- 新增 `test/clipboard-bridge.test.js`（16 项）：中继转发与 origin/source 双校验、超长拒绝与回执、宿主写入成功/失败、失败提示只一次。
- `test/clipboard-plugin.test.js` 扩到 42 项：新增客户端仿真（原生成功不发消息、原生被拒走宿主、无回执/`ok:false` 走 `execCommand`、非 iframe 不接管、未知 token 忽略）。合并上游后全量 19 套 / 746 项断言。
- 规格：[007-webview-clipboard-copy](docs/sdd/specs/007-webview-clipboard-copy/spec.md)。
- 规格：[008-webview-keybridge](docs/sdd/specs/008-webview-keybridge/spec.md)。
- 候选规格：[009-auto-focus-on-enter](docs/sdd/specs/009-auto-focus-on-enter/spec.md)（草稿，暂缓：焦点进入面板时自动激活输入框）。

## 1.0.5

**忠实窗口（面板）**

- **打开面板就把 DSH 工作区切到当前 VS Code 文件夹**：DSH 的「当前工作区」由页面自己恢复（上次的选择 → 最近活跃工作区），进程 cwd 与 `workspace/create` 都改不了它，所以在 A 项目用完后换到 B 项目，面板仍停在 A。现在由新增内置插件 `dsh-vscode-workspace`（可关闭）在页面侧调 DSH 公开客户端服务完成切换：已在该工作区时不动（不新建多余会话），否则先幂等注册再打开。
- 新配置 `dshPanel.pinWorkspaceToVSCode`（默认 `true`）：关闭后不安装插件、不下发路径、不切换，行为与 1.0.4 一致；空窗口（未打开文件夹）不会把主目录钉成工作区。
- **失败都可见**：插件装了但没重启 dsh web（8 秒无回执）、旧版 dsh 缺客户端服务、切换抛错，各有中文状态栏提示与出路（手动在 DSH 侧栏选择）。
- `dshPanel.autoRegisterWorkspace` 的说明修正为「只登记，不改变 DSH 当前选中的工作区」。

**测试**

- 新增 `test/workspace-pin.test.js`（73 项）：插件声明与零干预约束、路径形状、中继协议（来源校验/超时/白名单/截断）、客户端仿真（惰性、切换、已就位、服务缺失、失败、轮询、幂等）、安装幂等。全量 15 套 / 577 项断言。
- 规格：[006-dsh-workspace-pin](docs/sdd/specs/006-dsh-workspace-pin/spec.md)。

## 1.0.4

**忠实窗口（面板）**

- **新增 `dshPanel.workspaceFileLinkAction = diffAndOpen`：点击对话里的文件链接直接看变更**，不再只是打开原文件。数据按三级降级：① 轮级——点击那条消息所属轮次的开始/结束原文（标题如 `a.ts · 第 7 轮`）；② 工作树 vs `HEAD`（标题写明 `与 HEAD 的差异`）；③ 普通打开（1.0.x 行为）。默认值仍为 `revealAndOpen`，需主动切换。
- **轮级数据来源**：新增内置插件 `dsh-vscode-changes`（仅宿主半边，随扩展分发、不经 npm），从 DSH 进程内的会话记录取出两侧全文，经一条鉴权路由交给扩展；只按「会话 + 轮 + 已记录的文件清单」匹配，不接受任意路径读盘；单侧 1 MiB 上限。
- **历史轮也能看**：会话存活期间，任意历史轮的 diff 都能在 VS Code 里并排展示；重启 dsh web / 会话释放后自动退回 `与 HEAD 的差异` 并提示。
- **不双开**：取数慢于 2.5 s 时宿主先回「已接单」（`reveal-ack`），客户端把等待放宽到 6 s 再回放点击，避免 diff 与 DSH 侧栏同时打开。
- **降级都可见**：二进制、单侧 > 1 MiB、本轮没改过、插件未安装（需重启 dsh web）、非 Git 仓库，各自有中文状态栏提示与下一步动作。

**测试**

- 新增 `test/dsh-changes-plugin.test.js`（45 项）与 `test/file-link-diff.test.js`（74 项）；扩充 `file-link-bridge`（37）、`file-link-client-sim`（46）、`workspace-file-link`（84）。全量 14 套 / 504 项断言。
- 规格：[005-file-link-turn-diff](docs/sdd/specs/005-file-link-turn-diff/spec.md)。

## 1.0.3

**修复（回退）**

- **回退 1.0.2 的侧栏裁剪改动**：该版本在拖动 VS Code 侧边栏时会令 DSH 侧栏闪烁、无法正常隐藏，缩窄时也不能在原有宽度自动隐藏。现已恢复 1.0.1 的裁剪行为（`crop = 侧栏宽度 + 4`，与字号无关），面板布局、配置项、按钮与命令均不变。
- 仅保留测量插件 0.1.1 的接口改进（宿主可强制请求上报，当前版本不调用），避免额外重启 dsh web。
- **已知遗留**：非默认字号（如 20）下侧栏会露出几十像素——需先用实测量自校准（插件上报 `innerWidth`，父容器量 iframe 实际宽度求真实倍率）验证 CSS zoom 语义，再重做换算，不在本版盲改。

## 1.0.2（已回退，见 1.0.3）

- 曾尝试：裁剪量按 zoom 换算 + 跨断点预测 + `request-layout` 校正。
- 回退原因：缩放换算依赖未实测的 CSS zoom 语义，预测值与实际测量形成反馈回路，表现为拖动时闪烁、不隐藏。

## 1.0.1

**忠实窗口（面板）**

- **面板顶部新增 28px 工具条 + 「隐藏/显示 DSH 左侧栏」按钮**：隐藏时对话区占满面板宽度；`dshPanel.dshSidebar=auto`（默认）在窄于 1024px 的面板（侧边栏、底部面板）自动隐藏，编辑器标签页保持显示；手动切换在窗口重载后保持，修改配置会清除手动选择。
- **零注入**：隐藏由父容器视口裁剪实现（iframe 加宽 + 左移 + `overflow:hidden` 裁切），不改 DSH 页面的 DOM、事件与状态。
- **宽度实时跟随**：新增内置只读测量插件 `dsh-vscode-layout`（随扩展分发，不经 npm）——在 DSH 里拖动分隔条（264–420px）、折叠成导轨（56px）、改变面板宽度之后，隐藏依然精确；展开态额外裁 4px，避开 DSH 拖动手柄热区。
- **失败不静默**：测量不可用时不裁剪并在状态栏提示一次；`dshPanel.dshSidebar=show` 时完全不介入（不安装测量插件、不裁剪、不显示工具条）。
- 新增命令「DeepSeek Harness: 切换 DSH 侧栏显示」(`dshPanel.toggleDshSidebar`)，可用命令面板 / 快捷键切换。

**测试**

- 新增 `test/dsh-sidebar.test.js`（61 项断言）：中继脚本 `vm` 真跑（策略 / 测量 / 按钮 / 消息 / 未测量兜底）、测量插件仿真（握手 / 上报 / 折叠 / 卸载）、插件分发与安装幂等；全量 12 套 / 343 项断言。

## 1.0.0 —— 第一个正式版本

**Copilot 桥接**

- **修复：在 Copilot 里能转接到 DSH、却收不到回答**——dsh 0.2.x 起助手正文改为「每个 step 一条 `assistant/message`」事件（正文在 `data.message.content` 的 `text` 块里），旧的 `assistant/chunk` 增量通道不再发送。扩展现在两代协议都认，实时轮询与历史回放共用同一套事件消费逻辑；某一轮结束却没有正文时会在回答里明确提示，不再静默空白。
- **模型条目对齐 DeepSeek 现役模型**：选择器里只保留现役条目——`DSH (DeepSeek Harness)`（跟随 DSH 设置）、`DeepSeek-V4.1-Flash (DSH)`（DSH 模型 id `deepseek-flash`）、`DeepSeek-V4-Pro (DSH)`（`deepseek-v4-pro`）；退役的 `DeepSeek-V4-Flash (DSH)` / `deepseek-v4-flash-vision-exp (DSH)` 条目移除，旧条目 id 仍解析到 `deepseek-flash`。
- **映射漂移自检**：每次会话首次提问时读一次 DSH 的 `session/modelCatalog`，条目与 DSH 在册模型失配时直接告警（DSH 的 `session.selectModel` 校验失败原本会静默回落默认模型）。
- 成本信息按 DeepSeek 调价后的价格更新；上下文/输出上限对齐 DSH 模型配置（1M / 384K）。

**忠实窗口（面板）**

- **点击对话里的工作区文件/文件夹链接 → 在 VS Code 资源管理器中定位并打开**：新增内置 DSH 插件 `dsh-vscode-file-links`（随扩展分发，不经 npm）。只有目标位于当前工作区且真实存在时才接管，否则自动回落到 DSH 侧边栏行为；`Ctrl/Cmd/Shift/Alt` + 点击可强制走 DSH 行为。行为由 `dshPanel.workspaceFileLinkAction` 控制（`revealAndOpen` / `revealOnly` / `off`）。

**测试**

- 11 套单测（280+ 项断言）覆盖面板桥接、路径解析、模型映射、事件消费、认证代理、配置净化等；另有真实 dsh 实例的端到端回归（含模型在册校验）。

## 0.8.45

- 从 VS Code 资源管理器拖拽文件到对话框时，引用源文件本身（`dsh-drop-caret` 0.2.3）。

## 0.8.44

- WSL Remote 场景启用受管认证代理；Remote 无代理时引导可达。

## 0.8.42 / 0.8.40

- 安全加固：配置输入净化、POSIX 场景去掉 shell 执行（采纳 PR #12 报告的第二层防御）。

## 0.8.41

- macOS 面板内 ⌘C/⌘V/⌘X 修复收敛范围为剪贴板三键（PR #14，内置插件 `dsh-webview-clipboard` 0.2.1）。

## 0.7.13

- Copilot 桥接首次发布：把 DSH 注册为 Copilot 聊天模型（`DSH (DeepSeek Harness)`）。
