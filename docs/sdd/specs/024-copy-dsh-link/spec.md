# 规格 024：复制 DSH 链接（标题栏图标 + 命令）

| 项 | 内容 |
| --- | --- |
| 编号 | 024 |
| 状态 | implemented |
| 负责人 | @Vithrive |
| 关联 | [宪法](../../CONSTITUTION.md) 第二/三条 · [spec 007（复制按钮回退）](../007-webview-clipboard-copy/spec.md) · [spec 023（双语）](../023-bilingual-ui/spec.md) |
| 创建 / 更新 | 2026-11-26 / 2026-11-27 |

## 1. 背景与问题

用户经常需要把「当前打开的 DSH」地址拿去别的浏览器 / 别的机器打开（演示、排查、
分享会话链接）。目前唯一入口是命令 `dshPanel.openInBrowser`——它**打开**浏览器，
不能只拿地址；面板内也没有任何「复制地址」的控件，用户只能打开浏览器后从地址栏手抄。

入口最初放在面板顶部工具条，两轮用户反馈后定为 **VS Code 标题栏（`view/title`）**：
紧跟既有「在浏览器中打开」图标（`navigation@1` 之后 `navigation@2`），且**其余三项保持
原相对顺序**——原为裸 `navigation`、order 全 0，VS Code `compareMenuItems` 按标题
localeCompare 平局排序（Open in Browser → Open in Tab → Refresh → Restart），
现改为全项显式 `@1..@5` 序号锁定该顺序。位置语义相邻（同一个地址的两种用法）、
位置显眼，且不占面板内空间、不碰 DSH 页面（红线一允许）。

复制的目标地址选定为 **`resolveBrowserUrl()`**（与「在浏览器中打开」同源）：
认证代理可用时带 `?token=` 的 `authenticatedUrl()`，否则裸地址拼启动令牌，
最后经 `toClientUrl()` 转成客户端可达地址——保证粘到任何全新浏览器都能直接打开
（Remote-SSH 下也是客户端可达地址，不是服务器回环地址）。**取舍**：剪贴板内容含
启动令牌，用户已确认接受（第 7 节安全约束：不进日志、不进 webview）。

## 2. 目标

- 标题栏 `view/title` 新增「复制 DSH 链接」图标按钮（紧跟「在浏览器中打开」）：
  点击 → 宿主复制 `resolveBrowserUrl()` 到系统剪贴板 → 通知给出可见的成功/失败反馈。
- 新增命令 `dshPanel.copyLink`：图标与命令面板共用同一段复制逻辑，面板未打开也可用。
- 失败必须用户可见（`showErrorMessage` 含原因与下一步动作），禁止静默。

## 3. 非目标

- 不改 DSH 页面（Web GUI）任何 DOM/脚本——按钮是 VS Code 原生标题栏图标。
- 不在面板内（webview / 工具条）放复制按钮——本能力全程不经过 webview（用户反馈收敛的最终形态）。
- 不做「复制裸配置地址 / 复制 iframe src」的多地址菜单（B 方案已定：只复制浏览器地址）。
- 不给命令配默认快捷键（用户自绑）；不加配置项（无新开关）。
- 不改 `dshPanel.openInBrowser` 的既有行为。

## 4. 用户故事

- 作为 **VS Code 用户**，我希望在标题栏一键复制 DSH 链接，以便粘到别的浏览器/发给别人。
- 作为 **VS Code 用户**，我希望命令面板里也有「复制 DSH 链接」，以便不打开面板就能用。
- 作为 **维护者**，我希望复制逻辑只有一处实现（图标与命令面板共用），以便行为不漂移。

## 5. 验收标准（必须可执行）

- **AC-1（图标位置与顺序）**：Given `package.json` 的 `contributes.menus["view/title"]`，
  Then 按 `navigation@N` 升序的渲染序列为
  `openInBrowser(@1) → copyLink(@2) → openInTab(@3) → refresh(@4) → restart(@5)`——
  即**原顺序不变**（openInBrowser → openInTab → refresh → restart）且 copyLink 紧跟
  openInBrowser；`when: view == dsh.webview`；全部显式个位 `@` 序号（防平局排序漂移）。
- **AC-2（点击 → 宿主复制 → 可见反馈）**：When 点击标题栏图标（或命令面板执行
  `dshPanel.copyLink`），Then 宿主 `resolveBrowserUrl()` → `vscode.env.clipboard.writeText`，
  成功 `showInformationMessage`（含「已复制」）。
- **AC-3（失败可见）**：Given `resolveBrowserUrl()` 抛错、`writeText` 拒绝、
  clipboard API 缺失或解析出空地址，Then `showErrorMessage` 含原因与**下一步动作**
  （改用「在浏览器中打开」）；`reason` 中的 `token=…` 必须脱敏；空地址不写剪贴板。
- **AC-4（地址不经过 webview）**：When 检查 `extension.js` 与面板 HTML，
  Then 不存在 `dsh-copy-link` 消息与面板内复制按钮——URL/令牌不进页面（回执链路已整体删除）。
- **AC-5（命令与清单）**：When 执行 `dshPanel.copyLink`（面板未打开也行），
  Then 走 `copyDshLinkCmd` 唯一实现；Given 命令清单项，
  Then `package.json` 注册（含 `$(copy)` 图标）且 `package.nls.json`/`package.nls.zh.json` 键集一致。
- **AC-6（不回归）**：面板 HTML 仍含侧栏切换按钮；`policy=show` 零干预行为不变。
- **AC-7（双语）**：命令标题经清单 nls 双语（023 AC-5 键集守卫覆盖）；
  运行时通知经 `tr()` 双语；en 下剥离 `<script>/<style>` 后可见文本零中文
  （023 AC-3/AC-4 守卫继续绿）。
- **AC-8（不注入红线）**：本能力零 webview 改动——不新增消息、不改面板 HTML/脚本；
  DSH 页面（iframe 内）零改动，既有「不碰 DOM」静态断言仍绿。

## 6. 兼容矩阵

| 场景 | 新版 dsh | 旧版 dsh | 说明 |
| --- | --- | --- | --- |
| Windows 本地 | 不适用（与 dsh 版本无关） | 不适用 | 复制走 `vscode.env.clipboard` |
| macOS 本地 | 不适用 | 不适用 | 同上 |
| Linux 本地 | 不适用 | 不适用 | 同上 |
| WSL Remote | 不适用 | 不适用 | `resolveBrowserUrl` 经 `toClientUrl` 转发 |
| Remote-SSH / Dev Containers | 不适用 | 不适用 | 同上；真远程无代理时带启动令牌 |
| 系统浏览器打开 DSH（非面板内） | 不适用 | 不适用 | 与 `openInBrowser` 共用 `resolveBrowserUrl`，行为一致 |

> 本规格不触碰 DSH 契约（纯宿主逻辑 + VS Code 原生菜单/剪贴板 API），无 dsh 版本差异。

## 7. 约束（引用宪法）

- **宪法第二条（零依赖零构建）**：只改 `extension.js` / `package.json` / nls / 测试，无新依赖。
- **宪法第三条（禁止静默降级）**：复制失败 → `showErrorMessage`（含原因与出路）。
- **宪法第四条（安全默认）**：地址只经 `resolveBrowserUrl()` → `vscode.env.clipboard.writeText`；
  不进 `spawn`/HTML 插值、**不进 webview**（无消息链路）；`reason` 脱敏 `token=`；不写日志。
- **配置开关**：无新增（不加配置项 = 无关闭语义可写，见非目标）。
- **测试**：先红后绿；新套件登记 `docs/TESTING.md` 测试地图。

## 8. 失败与提示

| 失败场景 | 用户可见提示（中文文案要点） | 出口动作 |
| --- | --- | --- |
| `resolveBrowserUrl()` 抛错 | `showErrorMessage`「复制 DSH 链接失败（原因）。可改用命令『在浏览器中打开』后从地址栏复制」 | 用户改用 openInBrowser 或重试 |
| 剪贴板写入被拒 | 同上（原因带 OS 错误） | 同上 |
| `vscode.env.clipboard` 不可用 | 同上（原因「当前 VS Code 不支持剪贴板 API」） | 用户升级 VS Code |
| 解析出空地址 | 同上（原因「未能解析 DSH 地址」）；不写剪贴板 | 用户检查 `dshPanel.url` 配置 |
| 面板未打开时用命令 | 不受影响（命令不依赖 webview） | 正常复制 |

## 9. 风险与开放问题

| 风险 / 未知 | 影响 | 应对 / 待验证 |
| --- | --- | --- |
| 剪贴板含 `?token=`（B 方案取舍） | 剪贴板可被本机其它程序读取 | 用户已确认；不进日志、不进 webview、spec 007 的既有日志脱敏规则继续生效 |
| 标题栏图标增多（现 5 个） | 窄侧栏下图标可能被折叠进「…」溢出菜单 | 与既有 4 项同规则；实机 F5 观察（待验证） |
| `vscode-webview://` 顶层文档 `navigator.clipboard` 可用性 | 本方案**不依赖**它（一律走宿主 `vscode.env.clipboard`），仅记录 | 无需验证 |

## 10. 验证记录

| 日期 | 方式 | 结论 |
| --- | --- | --- |
| 2026-11-26 | `TMPDIR=/tmp npm test`（**27 套 / 1578 断言**，含 `copy-link` 28 断言、`bilingual-ui` 119） | 通过（标题栏图标版 + 顺序修复） |
| 2026-11-26 | VS Code 本机源码核对（`compareMenuItems`：组名 → order → 标题 localeCompare 平局） | 确认原顺序成因与 @ 序号锁定方案 |
| 2026-11-26 | 实机 F5（按钮点击 / 命令面板 / Remote） | **待验证**（沙箱无 VS Code 图形界面） |

**AC → 断言映射**：AC-1 → `copy-link.test.js` [1]（菜单位置与 @ 序号）；
AC-2/AC-3 → `copy-link.test.js` [3][4]（成功/失败通知、脱敏、空地址）；
AC-4 → `copy-link.test.js` [2]（无 `dsh-copy-link`、面板 HTML 无按钮）；
AC-5 → `copy-link.test.js` [5][6] + `bilingual-ui.test.js`（清单键集）；
AC-6 → `copy-link.test.js` [2] 对照组 + `bilingual-ui.test.js` [6]；
AC-7 → `bilingual-ui.test.js` [6]；AC-8 → 既有「不碰 DOM」断言仍绿。

## 11. 变更历史

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-26 | 初稿 | 面板工具条复制 DSH 链接立项（B 方案：带 token 浏览器地址） |
| 2026-11-26 | 按钮改纯图标（去文字 span，`data-state` 三态图标 + aria/title 反馈） | 用户反馈：按钮不需要文字显示 |
| 2026-11-26 | 按钮移出面板工具条 → VS Code 标题栏 `view/title`（`navigation@5`，紧跟「在浏览器中打开」）；删除 webview 消息链路（`dsh-copy-link*`） | 用户反馈：移到「在浏览器中打开」按钮后面 |
| 2026-11-26 | 修复标题栏顺序回归：五项改全显式 `@1..@5`（原四项裸 `navigation` 靠标题平局排序，显式序号曾按声明顺序重排）；新序 = 原序 + copyLink 插在 openInBrowser 后 | 用户反馈：其它按钮跑到「在浏览器中打开」前面了 |
| 2026-11-27 | 文档同步：§5 AC-1~AC-4/AC-8、§3 非目标、§7/§8/§9 由工具条按钮版改写为标题栏版（上轮 `str.replace` 未命中的漏网处） | 用户指出 spec 51-54 未同步 |
