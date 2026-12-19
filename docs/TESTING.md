# 测试与 TDD 指南

> 本仓库**没有测试框架**（宪法第二条：零依赖）。所有测试是「Node 脚本 + 自带断言 + 进程退出码」，
> 由 `scripts/run-tests.js` 串行驱动。本文说明：TDD 在本仓库怎么落地、测试分几层、
> 每个套件覆盖什么、怎么写新测试、失败怎么查。

## 1. 命令

```bash
npm test                      # 语法检查 + 26 套离线单测（1548 项断言）
npm run test:one -- file-link # 只跑文件名含 file-link 的套件（TDD 内循环）
npm run test:verbose          # 逐套件完整输出（看每个 ✓/✗）
npm run test:all              # 追加真实 dsh e2e（需本机已安装 dsh）
node test/xxx.test.js         # 单套件直跑（最细粒度）
```

退出码约定：`0` 全绿；`1` 断言失败/异常；`2` 环境问题（端口被占、找不到套件）。
CI 只认退出码，不看输出格式。

## 2. TDD 循环（本仓库的具体做法）

```
① 写 spec 的验收标准（Given/When/Then，见 docs/sdd/templates/spec.md）
② 在对应套件里加一个「当前必然失败」的断言（红）
   npm run test:one -- <主题>   → 确认它因「功能不存在」而失败，而不是因写错而失败
③ 最小实现让它变绿（不做多余设计）
   npm test                     → 确认没有打翻别的套件
④ 重构（提取纯函数、去重、补注释），全程保持绿
⑤ 补负面用例：关闭开关 / 平台不符 / 非法输入 / 超时 / 竞态
⑥ 更新 docs/TESTING.md「测试地图」与 spec 的验证记录
```

硬规则（来自宪法第八条）：
- **bug 修复必须先有复现测试**，并确认它在修复前是红的。
- **新增行为必须有断言**；只改注释/文档的提交不需要。
- 一个任务组一次提交；测试与实现同提交（不要「下个 PR 再补测试」）。

## 3. 测试分层

| 层 | 目标 | 手法 | 典型套件 |
| --- | --- | --- | --- |
| L1 纯函数 | 解析、判定、映射、序列化 | 直接调 `__internals` | `dsh-stream-events`、`dsh-model-mapping`、`config-sanitize` |
| L2 协议/桥 | webview 中继脚本、消息协议 | `vm` 真跑生成的脚本 + 假 `acquireVsCodeApi` | `file-link-bridge`、`workspace-file-link` |
| L3 仿真环境 | 浏览器侧插件行为、平台差异 | 最小 DOM/事件/定时器仿真 + 假 UA | `file-link-client-sim`、`macos-keysim` |
| L4 真实进程 | dsh 认证与 RPC 契约 | 本机 spawn 独立 dsh 实例 | `e2e-real-dsh` |

补充：还有「生成物检查」——源码以模板字符串生成的插件（`clipboardPluginFiles()`）必须对生成结果做
`node --check`，因为模板转义写错会让**所有平台**的 DSH 页面加载失败。

## 4. 测试地图

改动某模块时，先看这里该跑哪些套件。

| 套件 | 断言 | 覆盖 |
| --- | --- | --- |
| `auth-proxy.test.js` | 21 | 令牌解析；裸地址 401 控制组；Cookie 换发与注入；dsh 重启后 401 自动重换；SSE 分块不被缓冲；WebSocket 升级透传；`localhost` 与 `127.0.0.1` 按 authority 独立换发 |
| `bilingual-ui.test.js` | 119 | 中英双语（spec 023）：守卫词法器自检（模板裸段 vs `${}` 分开判、格式标记白名单、`tr` 形态、顶层求值判定的合成用例）；`resolveLocale` 全分支（zh 系 / 其它语言 / 未知 / 设置覆盖 / 非法值回落）；`tr` 选语、`{name}` 占位、缺英文回退中文且只警告一次；**静态守卫**：`extension.js` 无裸中文字面量 + `tr` 形态合法 + 无顶层求值（语言不被锁死在缺省值）、插件 `lib/*.js` 无裸中文、`package.json` 全 `%key%` 且两份 nls（英/中）键集一致并覆盖全部占位、en 纯英文、无嵌套 `%…%`、`dshPanel.locale` 声明齐全；面板 HTML 中英双语（工具条 `aria-label`/文字、复制按钮不在面板 HTML（024 移至标题栏）、`<html lang>`、剥离 `<script>/<style>/注释` 后可见文本零中文 + zh 对照组防架空）；⏳ 产地标记跨语言读回（写入按当前语言、读取中英都认、角色/无标记不误判）；工作区跟随失败提示按 `reasonCode` 本地化 + 旧插件 `reason` 透传（zh 与改造前逐字节一致）；**清单语言 ≠ 运行时语言时的一次性提示**（`localeSplitWorthNotifying` 全分支 + 只弹一次 + 恢复缺省，AC-11）；新增运行时文件（`i18n.js`/`package.nls*.json`/`dsh-plugins`）不被 `.vscodeignore` 挡掉（含 3 条正例证明匹配器有效） |
| `bundled-plugin-vendor.test.js` | 33 | 内置插件 vendor 防清理（Issue #31）：三个插件 vendor/node_modules 双份落盘且内容与扩展内置一致、profile `dependencies` 声明 `file:./vendor/<name>`、`.ignored` 式清理（只清 node_modules）后自愈、vendor 与 node_modules 双缺失时从扩展内置文件重建、重复安装幂等 |
| `clipboard-bridge.test.js` | 16 | 复制按钮回退（007）的中继与宿主：合法 `clipboard-write` 转发、origin/source 双校验、超长不转发并回 `ok:false`、宿主回执回传 iframe、`vscode.env.clipboard.writeText` 成功/失败回执、失败提示只一次 |
| `clipboard-plugin.test.js` | 42 | 生成文件的语法真实通过；只拦 ⌘C/⌘V/⌘X（不拦 ⌘A/撤销/光标）；macOS + Electron + iframe 三重门控；不写 `dependencies`；`cordis.patch.yml` 结构；复制按钮三级回退（原生成功不发消息、原生被拒走宿主、无回执/`ok:false` 时 `execCommand` 兜底、非 iframe 不接管、未知 token 忽略）；配置开关与“不拦 click/不碰 readText”约束 |
| `command-execution.test.js` | 5 | `runCommandOk`/`runCommandOutput` 真实命令成功与失败；元字符注入拒绝；POSIX 无 shell / Windows 引号路径两条执行路径 |
| `config-sanitize.test.js` | 14 | `getHost` 白名单与回退；`getPort` 整数/范围；`sanitizeCommand` 拒绝 `& \| < > ^ % ! " \` ;` 与换行；合法带空格路径保留 |
| `copy-link.test.js` | 28 | 复制 DSH 链接（spec 024，标题栏图标版）：`view/title` 菜单位置（渲染序 = 原顺序（`openInBrowser → openInTab → refresh → restart`，原靠 VS Code 标题 localeCompare 平局排序）+ `copyLink` 紧跟其后；五项全显式 `navigation@1..@5` 锁定、恰好五项、`when` 一致）；**地址不经过 webview**（`extension.js` 无 `dsh-copy-link`、面板 HTML 无复制按钮、侧栏按钮对照组仍在）；`copyDshLinkToClipboard` 成功/失败/空地址/clipboard API 缺失分支（`token=` 脱敏、成功结果只 `ok` 字段）；`copyDshLinkCmd` 成功 `showInformationMessage` / 失败 `showErrorMessage`（含出路）；`package.json`/两份 nls/`activate`/`$(copy)` 图标注册齐 |
| `dsh-changes-plugin.test.js` | 67 | `dsh-vscode-changes` 宿主插件（按真机契约重写）：包声明/语法/不写 dependencies；路由参数校验（缺参/越界/超长）；公开钩子自捕获两侧全文（`fs/write-intent` **与** `fs/edit-intent` + `turn/end`）：同轮多次编辑合并为一条净变更、write+edit 混用仍一条、跨轮互不累积、改回原样不列出、 新增/删除文件两侧 absent；`summary()` 权威清单匹配（未记录路径不读盘）；shell 直接改动 `no-text`；会话释放 `released` / 轮无记录 `no-record` / 服务形状不符 `unavailable` 三种 404；二进制与超大；同轮取最新事件；**路径候选归一（010）**：`../x` 与绝对写法（含 `cwd/../x`、Windows 反斜杠）互相命中，工作区外文件也能取到两侧全文；**`turn=latest` 跨轮出口已移除（013）**（400，具体轮次照常出数、自捕获记录按绝对写法命中） ；**轮快照出口与旗标（026 AC-11/12）**：no-text 但 summary 带 snapshot → 出口 `{cwd,path,snapshot}` 形态、binary/oversized 旗标优先于 snapshot 短路 |
| `dsh-model-mapping.test.js` | 38 | 条目 id/名称（改 id 会丢用户已选）；非 `dsh` 条目映射到 DSH 在册模型；provider info 字段合法（成本串/上限/capabilities/推理档位 schema）；`findMissingDshModels` 漂移检测；诊断文件落临时 HOME |
| `dsh-sidebar.test.js` | 197（有 1 条 zoom 断言待随 1.0.3 回退更新，既有问题、与 005 无关） | 侧栏裁剪中继脚本（`vm` 真跑）：stage/clip 分层与缩放解耦、auto/show/hide × 宽度、280/420/56/0 与 `+4` 手柄余量、异常测量丢弃、按钮切换与上报、宿主 `toggle`/`config` 消息、未测量时不裁并上报 unavailable；测量插件文件/声明/语法/安装幂等/`show` 不安装；插件客户端仿真（握手前静默、上报、拖动重报、折叠标记、卸载清理、元素缺失不误报）；**抽屉态回归（015）**：grid 首轨优先测量 + `drawer` 上报（矩形 280 不算数）与 grid 不可解析回退、抽屉态 `crop` 恒 0、按钮/命令转调 `layout-toggle`（不写覆盖）、回执补发 `request-layout` 与 `dsh-sidebar-toggle-failed`（reason 白名单 + 每类提示一次）、缺 `drawer` 字段走 004 老语义、**240–1400 固定点收敛扫描（无 2-周期振荡、分段 0/56/284）**；**抖动诊断与缩放校准（016）**：插件环形日志（形状/120 上限/clear/`innerWidth`）、1s≥7 次翻转自动 `layout-diag(flip-storm)` 与 10s 限流、`layout-diag-request` 导出回包、中继实测 ratio 裁剪（1.25→70/355、0.75→42/213）与缺失/越界回退、ratio 回退留痕、auto 拖动 150ms 尾沿去抖、诊断合并上报 `dsh-sidebar-diag` 与 600ms 超时兜底、扩展侧 `normalizeSidebarDiag` 净化 + 输出面板写入 + 状态栏一次提示 + 命令与兜底文案、**四档缩放 × 240–1400 收敛扫描（期望 `round(轨道×s)`）**；**手动选择跨断点保持（017）**：抽屉态点「显示/隐藏」同时写覆盖（`dsh-sidebar-state`）并同步页面内 `sidebarOverride`、拉宽到 900/1200 后按用户选择执行（不再被 auto 重算冲掉）、拉回抽屉态展示仍按 `collapsed`、grid 态手动显示后拖动同样不被重置；**调试日志落盘（018）**：`dshPanel.debugLogToFile` 默认关不建文件、开启后诊断包/事件写入 `<HOME>/.dsh-debug/dsh-vscode-debug.log` 并首次提示路径、`token=` 脱敏、超 2MB 轮转 `.log.1`、命令「打开调试日志」打开/指引、目录不可写时提示一次且输出面板照写；**事件流自动落盘（019）**：关闭不产生 trace 消息（零队列/零定时器）、开启后 1s 批量推送（含 layout）并一次追加 `[sidebar-trace]`、单包 ≤200 上限、热开关、条目白名单净化、`[env]` 环境行 |
| `dsh-stream-events.test.js` | 22 | `assistant/message` 只回写 text 块；旧 `text-delta` 增量；历史 `block-end` 不重复；`seq` 游标推进；`turn/end` 结束与异常原因；空事件列表安全 |
| `session-history.test.js` | 21 | 会话历史游标（spec 022）：新语义（省略 throughSeq 取尾部、只发 1 次）/ 旧探测两步 / 两代越界文案解析 / 空会话 / 老 dsh `session.history` 兜底 / `[history]` 路径留痕不刷日志 |
| `file-link-bridge.test.js` | 58 | `vm` 真跑 webview 中继脚本：握手 ack（含重试）、reveal 转发、result 回传、origin/source 校验、`off` 模式不转发；`dsh-open-link` / `insert-selection` 既有中继不受影响；diff 模式 `ack.diff`、轮坐标透传与非法坐标丢弃、`reveal-ack` 回传；`off` 模式 ack 仍允许登录/外链；**行号 `line` 字段净化**（025 AC-5：正整数 ≤1e8 透传、0/负/小数/NaN/Infinity/字符串/超上限整字段丢弃、缺省不产生字段、上下边界） ；**变更卡片字段（026 AC-5）**：`card:true` 时非 diff 模式也透传 change/card、非 card 且非 diff 模式仍丢 change（005 不倒退）、`card` 非严格 true（字符串/数字/对象）连同 change 一并丢弃 |
| `file-link-client-sim.test.js` | 94 | 插件客户端仿真：未 ack 前不介入；命中按钮 → 阻断 + 发 reveal；**`<a href>` 本地路径 anchor 接管（Issue #32）**：分隔符相对路径/盘符绝对路径/内部子节点命中、外部链接与 `#锚点` 与非本地 scheme 与修饰键不接管、回执失败回放；`ok=true` 不回放 / `ok=false` 回放 / 超时回放；修饰键不接管；非链接按钮不接管；独立浏览器不打招呼；卸载后清定时器；diff 模式带轮坐标、`reveal-ack` 把等待从 2.5 s 放宽到 6 s；坐标两条退路（无 `ctx.get` 只有属性访问、祖先无标记取「前一个」标记行）；**布局 ack（`{layout:true}`）不得覆盖 `diffMode`**（真机根因回归）；无轮标记**不带任何轮坐标**（013：不跨轮展示、回到 005 AC-7）；上报 DSH 会话 `cwd` 与缺失时不带；诊断环形日志 `log()/.clear()/.cwd()`、失败原因码 `reason`；**行号链接（025）**：button 形态 title+文字剥 `:12`/`:12:34`/`:12-20`/`#L12`/`#L12-L20` 取起始行、裸 `文件名:行号` anchor 接管（白屏根因回归）、带 line 不带 change（不开 diff）、无行号不产生 line 字段、外部 scheme（https/tel/data）与 `#锚点` 不接管 ；**变更卡片（026）**：文件行接管（隐藏 span 绝对路径 + `{sessionId,turn}` + `card:true`、回执不回放）、多文件 header 取第一个文件（对齐 `openReview(0)`）、单文件 header 自带 describedby、折叠按钮（`aria-expanded`）不接管、Ctrl 修饰键不接管、无坐标 → 无 change 仍带 card、普通文件链接不带 card 字段（025 不变） |
| `file-link-diff.test.js` | 161 | 轮级 diff 宿主侧：坐标净化、匹配候选、标题（轮级 vs HEAD）、二进制/体积判定；404 三种含义（`released`/`no-record`/`unavailable`）与 `no-text` 的原因映射及各自文案；`dsh-diff` 虚拟文档存取与容量淘汰；三级降级（P1 → P0 → L0）与提示文案；git 基线（无改动/非仓库/空仓库/二进制/超大）；`handleWebviewMessage` 接单回执与非法坐标丢弃；**工作区外链接（010）**（只按点击所属轮取数、失败回执带 reason）；**latest 跨轮坐标移除（013）**（净化拒绝、latest 坐标零查询走 P0、no-change/no-record 不换轮、no-coord 文案）；**opt-in 兜底（012）**：默认关闭不读盘、开启后 git 对比 → 打开、revealAndOpen/revealOnly 行为、不存在路径不接管：只用轮级记录开 diff（不定位/不读盘/不跑 HEAD）、行号后缀重试、无坐标不猜、各失败原因文案、非 diff 模式提示切到 `diffAndOpen` ；**AC-10 untracked 盲区（026 实机回归）**：`diff --quiet` 0 + `cat-file -e` 128 → absent（开新增 diff）、意外错误码保守 null、P0 落 L0 补状态栏提示（含无坐标直达路径） ；**轮快照还原（026 AC-11/12）**：`materializeSnapshotSides`（两侧 tree→全文、新文件/删除单侧 absent、双 absent→no-text、rev-parse 失败/路径出库/读取不确定→null、NUL→binary、超 1MiB→oversized）、`resolveTurnChangeBody` 胶水（快照→P1 同路径/失败→no-text）、binary/oversized 旗标→直落 L0、AC-10 untracked 分支 NUL 加固 |
| `key-bridge.test.js` | 105 | 快捷键转发 + 聚焦输入框（008）：`normalizeCombo` 三平台 `mod` 展开与 chord/无修饰键拒绝、配置逐条校验（`true`/非法 id/原型键/64 条上限）、默认表合并与 `false` 禁用、`vm` 真跑中继（hello→`keys-ack`、gesture 白名单与夹带 `command` 丢弃、F6 交还焦点 `blur`+`focus`、配置热更新不重载、`dsh-focus-input`→`frame.focus()`+回执透传）、宿主只按自己的表执行命令与失败提示只一次、`requestInputFocus` 回执/超时/抢占、面板未打开时的三步候选（`<viewId>.focus` → 容器命令 → 探测）与「不弹视图选择器」、失败提示含已试命令、成功时记录生效命令、贡献点（命令/键位/`when`/设置）与 `setContext` 同步、停用回执 `keys-ack{enabled:false}`（028） |
| `key-bridge-client.test.js` | 76 | `dsh-vscode-keys` 客户端仿真：未握手不注册监听、命中键只上报物理键事实（不带命令 id）、DSH `catalog`/`fixedCatalog` 让位与目录订阅跟随、无 `shortcuts` 服务降级仍转发、F6→`focus-release`、DSH 弹窗（按键录制）内不抢键、排障 API（`bindings()`/`owner()`/`rows()`/`prefs()`/`refresh()`）、`focus-input`（`conversation.input.for(ctx).focus()` → composer DOM 回退 → `ok:false`）、IME/长按/页面已处理不拦、独立浏览器完全不介入、目录连续变更不重入订阅/停用释放订阅/重新启用恢复（028） |
| `macos-keysim.test.js` | 24 | macOS UA 下逐键行为与 IME/修饰键过滤；Windows 与非 iframe 场景完全不激活 |
| `remote-mode.test.js` | 34 | 重写（上游）：URL-only 回环判定、`needsPortForwarding` 分类、远程受管认证代理开关与实例重建、转发失败的可读错误 |
| `remote-auth-proxy.test.js` | 28 | 真远程受管认证代理（上游）：真实 TCP 转发器模拟 VS Code 端口转发；客户端 authority 的 Cookie 换发、远程 403 拦截、扩展侧 `/api` 密钥头、浏览器打开地址转发、面板 CSP 与 `asExternalUri` 失败报错 |
| `packaging.test.js` | 54 | 打包脚本（`scripts/package.js`）：版本命名 `X.Y.Z-dev.N` / `-rc.N` / `X.Y.Z` 与 N 递增（`out/` 同 base 同族最大值、`package.json` 自身同族 N 一并参与、取大 +1；dev/rc 两族独立）、**显式基版本**（debug/rc 可传 `X.Y.Z`：不看 `package.json`、传带预发布号的版本取其基、同 base 时自身 N 仍参与、release 忽略它）、正式版拒绝预发布号且**不调 vsce 不改文件**、`out/` 扫描只认同 base 同族（换 base / 换族不串）、参数解析（默认 `out/` + `--out` + 显式版本 + 5 类错误输入：缺模式/未知模式/形态非法/多余参数/正式版收参数）、打包期间临时改版本后**四条路径（成功 / vsce 失败 / runner 抛异常 / 未产出文件）都逐字节恢复 `package.json`**、显式基版本端到端（`1.1.3-rc.1` → `rc.2` 递增 + 打包期间确实写成目标版本）、**预防性警告**（`releaseTagWarning`：已有 `vX.Y.Z` tag → 警告并指路传基版本、无 tag / 非 git 仓库 / 无 git → 不打扰；`main` 层打印在打包前且**不拦截**、release 模式不给该警告、警告路径下仍逐字节恢复）、产物路径 `<out>/<name>-<version>.vsix`、`.gitignore`/`.vscodeignore` 忽略 `out/`、npm scripts 接线、npx 缓存兜底（只读 HOME / 只读 tmpdir 沙箱：**真写探针**判断可用性，`accessSync(W_OK)` 认不出只读挂载） |
| `open-external-plugin.test.js` | 107 | 远端登录/外链插件：插件文件/声明完整性；0.2.0 click/auxclick 桥（`_blank` 普通左键让 DSH 先处理、DSH `preventDefault` 让位、`stopPropagation` 仍转交、修饰键/中键立即接管、`_self`/同源/download/非 http(s)/超长不碰、macOS Ctrl+click 不抢右键、去重、卸载清理）；`window.open` 登录桩与 `kind=login/popup/link`；webview 中继（ack `externalLinks`、kind 白名单、`dsh-external-links-config` 热更新、off 仍可登录） |
| `external-link-open.test.js` | 52 | 外链宿主路由（spec 014）：`dshPanel.externalLinkAction` 默认/三值/非法回退；`parseHttpUrl` 只放行 http(s)；`systemBrowser`/`vscodeBrowser`/`off`/login/popup 分支；`simpleBrowser.show` 失败提示一次 + 回退系统浏览器；`openExternal=false` 可见提示；真远程回环 `asExternalUri`；插件 0.2.0 落盘/幂等、`file:./vendor/<name>` 依赖声明与 vendor 副本 |
| `desktop-app-support.test.js` | 62 | 官网 Windows 桌面版（上游）：安装目录定位（注册表 InstallLocation / 默认目录）、**自定义目录复现（Issue #29：`/f … /d` 输出无 InstallLocation）、卸载项子键提取与逐条读取、`DisplayIcon` / `UninstallString` 反推、含空格子键加引号、`REG_EXPAND_SZ` 展开、注入式 `probeDesktopDshCli`（run/exists/env/force）命中**、启动优先级（PATH → 桌面版 CLI → npx）、含空格路径的 cmd.exe 引号、源码级接线；`DESKTOP_CLI_REL` 用 win32 语义，Linux CI 同样可测 |
| `workspace-file-link.test.js` | 136 | 插件文件齐全/声明/语法；中继脚本语法 + 协议字段；路径解析（相对多工作区、绝对、`../` 越界、不存在、`:12`/`#L12` 行号）；`revealAndOpen`/`revealOnly`/`off`；安装幂等 + vendor/node_modules 双份落盘与 `file:./vendor/<name>` 依赖声明（Issue #31，双缺失可重建）；`diffAndOpen` 枚举与 `dsh-vscode-changes` 安装（只宿主半边、登记 bundles、幂等、落盘语法通过）；相对路径按 DSH `cwd` 解析（011，cwd 指向别处时不命中 VS Code 同名文件）、cwd 为空/非法退回旧解析；中继透传 `cwd`、只透传具体轮次（`latest` 被丢弃，013）；**行号链接（025）**：`sanitizeLinkLine` 净化边界（1e8 上下限/NaN/小数/字符串）、带 line 打开带 `selection`（0-based）、diff 模式带 line 不取轮级不开 `vscode.diff`、非法 line 按无行号降级、文件不存在回执 ok=false + 状态栏出路；**工作区外 + 行号**：`outOfWorkspaceFileAccess` 开启 → 打开跳行不开 diff、关闭（默认）→ ok=false + 状态栏给出开关出路 ；**变更卡片（026）**：`shouldInstallChangesPlugin` 门控（非 off 常装/off 不装）、card 在 revealAndOpen 模式也请求轮级并开 `vscode.diff`、P1/P0 全失败降级 L0 打开原文件仍 ok=true、卡片也先回 `dsh-reveal-accepted`、工作区外文件用 DSH 记录出 diff（010 边界） |
| `workspace-pin.test.js` | 98 | 工作区跟随（006 + spec 023）：插件包声明（`dsh.client.platform=web`、bundle patch、无依赖）与「不碰 DOM/localStorage」静态约束、**client `PLUGIN_VERSION` 与 `package.json` 版本一致**（漂移 = 升级不生效）；`workspacePinPath`/`workspacePinEnabled`/路径形状（空窗口、开关、URL、控制字符、超长）；中继脚本独立消息 `workspace-pin`（origin/source 双校验、8s 超时上报、结果状态白名单与 reason 截断、**`reasonCode` 机器码白名单转发**——合法透传 / 非法与超长丢弃 / 旧插件字段缺席、特殊字符路径不破坏脚本）；客户端仿真（未握手惰性、`create`+`openWorkspace` 各一次、已就位不动作、服务缺失上报 unsupported、失败上报 failed 且带 `reasonCode` 三码与英文 reason、DSH 自有错误透传不带码、未就绪轮询、重复下发幂等、非父级消息不认）；`ensureWorkspacePlugin` 落盘/登记/幂等 + vendor 副本与 `file:` 依赖声明（Issue #31） |
| `e2e-real-dsh.test.js` | — | 真实 dsh：启动参数与扩展一致；捕获 `dsh web:` 令牌；裸地址 401；经代理 200；真实 RPC 信封调用；结束清理 |

## 5. 写新测试的骨架

新建 `test/<主题>.test.js`，复制下面骨架（与现有套件风格一致）：

```js
'use strict';
/**
 * <主题> 回归测试。
 * 运行：node test/<主题>.test.js
 * 覆盖：<逐条列出，评审据此判断是否够>
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

// ── vscode 桩：只实现本套件用到的 API ──
const state = { config: {}, folders: [] };
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => (k in state.config ? state.config[k] : d) }),
    workspaceFolders: state.folders,
    fs: { stat: async () => ({ type: 1 }) }
  },
  env: { remoteName: undefined },
  window: { showWarningMessage: async () => undefined, showInformationMessage: async () => undefined },
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const I = require(path.join(__dirname, '..', 'extension.js')).__internals;

(async () => {
  ok(typeof I.目标函数 === 'function', '函数已导出到 __internals');
  // ……断言……
  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
```

要点：
- **必须** `Module._load` 拦截 `vscode`：`extension.js` 顶层 `require('vscode')`，不拦截直接崩。
- 需要 `fs`/`http`/子进程时，尽量用真实临时目录、真实回环服务（如 `auth-proxy` 的假 dsh），
  而不是继续 mock——真实 I/O 能抓到端口/编码/时序问题。
- 临时资源一律清理；固定测试端口（如 31117/3199）使用前探测占用。
- 涉及 HOME 的测试必须临时改写 `os.homedir` 并在 `finally` 里恢复（见 `dsh-model-mapping`）。

## 6. 各层编写要点

**L2 中继脚本**：用 `vm` 执行 `buildIframeHtml()` 内联脚本，注入假 `document`/`window`/
`acquireVsCodeApi`，捕获 `postMessage` 与宿主回执。测 `origin`/`source` 校验时，构造不同
`event.origin` 与 `event.source` 断言「不处理」。

**L3 插件仿真**：`file-link-client-sim.test.js` 用 `vm` 加载真实 `lib/client.js`，提供
`window.__ModuleLoader__.load`、`document.addEventListener`、`setTimeout` 队列，手动触发
`click`/`message`，并统计「DSH 自身打开被调用次数」以验证回放语义。

**L4 e2e**：只在需要验证 dsh 真实契约（认证换发、RPC 信封、事件结构）时写；
默认 `npm test` 不跑，CI 不跑（CI 无 dsh）。e2e 必须：用独立端口、独立实例、结束时强杀进程树。

## 7. 断言设计原则

1. **每个正面用例配一个负面用例**：开关关闭、未握手、平台不符、非法输入、越界路径。
2. **断言用户可观察结果**，而不是实现细节：断言「发出去的 message 形状」「progress 文本包含 ⚠️」，
   而不是「内部变量为 true」。
3. **钉住契约字符串**：协议字段（`source`/`type`）、DSH 端点名、模型 id、配置键名——这些改了就断，
   断得越早越好。
4. **时序相关要留余量**：等待用「轮询 + 超时」，不用固定 `sleep` 当作唯一同步手段。
5. 断言文案用中文，说明「期望的行为」而不是「实现」。

## 8. 失败了怎么看

| 现象 | 常见原因 |
| --- | --- |
| `Cannot find module 'vscode'` | 忘记 `Module._load` 拦截，或拦截写在 `require` 之后 |
| 端口被占用 / `EADDRINUSE` | 上次 e2e 进程未清理；先释放端口再跑 |
| 断言在 CI 红、本地绿 | 平台差异（路径分隔符、`shell`、大小写）或时序；用 `process.platform` 分支断言 |
| 中继脚本相关测试失败但源码「看起来对」 | 模板字面量转义（`\\\\`）、CSP nonce、`event.origin` 精确匹配 |
| `__internals` 里没有目标函数 | 新增函数没有导出到 `module.exports.__internals` |
| macOS 键位测试失败 | 门控条件（iframe/Electron/macOS UA）与环境构造不一致 |

## 9. 完成标准

- `npm test` 全绿（含语法检查）；
- 新增/修改行为在测试地图中有对应行；
- 新增断言数出现在 PR 的「测试证据」里（套件名 + 断言数）；
- 涉及真实 dsh 契约的改动已跑 `npm run test:all`，结果写进 spec 的验证记录。
