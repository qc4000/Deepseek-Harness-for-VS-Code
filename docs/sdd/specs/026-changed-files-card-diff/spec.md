# 规格 026：变更卡片点击在 VS Code 打开本轮 diff

| 项 | 内容 |
| --- | --- |
| 编号 | 026 |
| 状态 | implementing（代码与测试完成，实机 F5 待验证） |
| 负责人 | @maintainer |
| 关联 | Issue #N/A（用户直报） · PR #N/A · 提交 `<sha>` |
| 创建 / 更新 | 2026-11-30 / 2026-11-30 |

## 1. 背景与问题

DSH 对话轮尾的「已编辑 N 个文件」卡片（`ChangedFiles.tsx`）展示该轮改动的文件清单。
点击（header 或文件行）当前行为（2026-11-30 真机 + 源码确认）：

```
onClick → openReview(index) → openChangesReview({sessionId, seq, turn}, index)
        → ctx.sidebarRight.openResource('dsh-resource://changes-review/session/<sid>/<seq>/<turn>', {params:{index}})
        → 纯前端打开 DSH 右侧栏 review tab（实测出现「第 4 轮改动」「左右对比」）
        → tab 再拉 GET /api/changes.summary + /api/changes.diff（按 seq）
```

问题：diff 只能在 DSH 右侧栏看，无法在 VS Code 编辑器里看（无法用 VS Code 的
编辑器能力：搜索、跳转、折叠、与其他窗口对照）。用户要求点击时**在 VS Code 打开本轮 diff**，
并保留按住 `Ctrl` 恢复 DSH 原行为的逃生口。

实地探索（Playwright + DSH 前端源码 `dsh-client-ui-deliverables`）确认的接入事实：

- 卡片根：`div[data-changed-files]`（React data-attr，稳定）；CSS 类名 `hz8-rW_*` 是 hash
  前缀，**跨版本会变，不得绑定**；
- header `aria-label`（「在侧边栏查看本轮改动」）与行 `aria-label`（「查看 X 的改动」）
  **本地化**，不得按文案匹配；
- 每个文件行的绝对路径藏在 `aria-describedby` 指向的 `<span hidden>` 里
  （React `useId`，id 形如 `:r1rf:-0`，`getElementById` 可取）；多文件卡片的 header
  **没有** `aria-describedby`（单文件卡片有）；
- 折叠按钮是卡片内唯一带 `aria-expanded` 的 button；
- 轮坐标：卡片祖先有 `data-chat-turn`（实测 turn=4，与右侧栏「第 4 轮改动」吻合）→
  现有 `turnOf()` 直接可用；sessionId 走现有 `currentSessionId()`；
- **`seq` 只在 React props 里，DOM 中没有** —— 但本扩展不需要它：复用自家
  `dsh-vscode-changes` 路由（按 `sessionId + turn + path` 查轮级两侧全文），
  与 DSH 原生 `/api/changes.diff`（按 seq）是两条独立数据通道。

**实机验证发现的降级链盲区（2026-12-10，补 AC-10）**：真机点「最新文件」卡片只打开原文件
（无 diff）。三级降级 P1→P0→L0 连败两级：① 该轮改动走 shell/脚本（无 `write`/`edit`
intent 钩子）→ changes 插件按设计返回 `no-text` → 退 P0；② 目标是 **untracked 新文件**
（从未 git add），而 `git diff --quiet HEAD` **不比较未跟踪文件、恒返回 0** →
`readGitHeadBaseline` 误判「与 HEAD 无差异」return null → P0 再败 → L0 只开原文件，
且全程除 P1 的「已退回与 HEAD 对比」外**无任何提示**（提示与最终结果不符）。
对照组 TERMS.md（write 工具新建、intent 捕获了两侧）P1 直接命中，故能开 diff。

## 2. 目标

- 点击卡片**文件行** → VS Code 打开**该文件**的本轮 diff（并排对比）。
- 点击卡片 **header** → VS Code 打开**第一个文件**的本轮 diff（对齐 DSH
  `openReview(0)` 的语义，只开 1 个标签页）。
- 按住 `Ctrl`/`Cmd`/`Shift`/`Alt` 点击 → 完全不接管，保持 DSH 右侧栏 review 原行为。
- 接管与 `dshPanel.workspaceFileLinkAction` 模式解耦：只要未设为 `off`，卡片点击
  一律在 VS Code 开 diff（卡片语义本就是「查看改动」）；`off` 时不接管。
- `dsh-vscode-changes`（轮级数据插件）改为**随文件链接接管常装**，保证任何模式下
  都有精确的轮级 diff 数据（否则只能降级 git HEAD diff，多轮累积时会多显示）。

## 3. 非目标

- 不接管卡片的折叠按钮（展开/收起文件列表）与 hover 预览（500ms 对比浮层）。
- 不改动 DSH 右侧栏 review tab 的任何行为（Ctrl 逃生口即它）。
- 不引入按 `seq` 查 DSH 原生 `/api/changes.diff` 的依赖（坐标用 turn，见 §1）。
- 不为「单文件卡片 header」新增分支（它天然带 `aria-describedby`，走同一取路径逻辑）。
- 不改变文件链接（button.fileLink / 普通 `<a href>`）的任何既有行为（spec 001/005/025）。

## 4. 用户故事

- 作为 **VS Code 用户**，我希望点「已编辑 N 个文件」卡片直接在 VS Code 看本轮 diff，
  以便用编辑器能力审阅改动而不必在 DSH 侧栏里看。
- 作为 **VS Code 用户**，我希望按住 Ctrl 还能在 DSH 侧栏看原生 review，以便保留原有习惯。
- 作为 **维护者**，我希望卡片接管复用文件链接插件的握手/协议/回放，以便一套协议两处用、
  不新增握手面。

## 5. 验收标准（必须可执行）

- **AC-1（文件行 → 该文件 diff）**：Given 宿主已 ack、模式 `revealAndOpen`，When 点击卡片
  文件行（`aria-describedby` 指向隐藏绝对路径），Then 插件 `preventDefault + stopPropagation`，
  reveal 消息含 `path`（绝对路径）、`change:{sessionId, turn}`（来自 `data-chat-turn` 祖先）、
  `card:true`，宿主执行 `vscode.diff`（轮级），回执 `ok=true`，不回放。
- **AC-2（header → 第一个文件 diff）**：Given 多文件卡片（header 无 `aria-describedby`），
  When 点击 header，Then 插件取**第一个文件行**的隐藏路径作为 `path`（对齐 DSH
  `openReview(0)`），其余同 AC-1；单文件卡片（header 自带 `aria-describedby`）走同一取路径逻辑。
- **AC-3（折叠按钮不接管）**：When 点击卡片内带 `aria-expanded` 的折叠按钮，Then 不发 reveal、
  不 preventDefault（DSH 展开/收起照常）。
- **AC-4（修饰键逃生口）**：When 带 `Ctrl`/`Cmd`/`Shift`/`Alt` 点击卡片 header 或文件行，
  Then 一律不接管（三底线③），DSH 右侧栏 review 照常打开。
- **AC-5（模式无关 + off 除外）**：Given 模式为 `revealAndOpen`（非 diff 模式），When 点击
  文件行，Then 中继**仍透传 `change` 与 `card:true`**（旧规则只在 diffAndOpen 透传 change，
  本规格为 card 放宽），宿主照样开 diff；Given 模式 `off`，Then 文件链接插件不安装，
  卡片点击保持 DSH 原行为。
- **AC-6（三级降级不回放）**：Given 轮级数据不可用（dsh web 重启 / 插件未装），When 点击
  文件行，Then 依次降级 P0（git HEAD 对比）→ L0（打开原文件），任一级成功即回执 `ok=true`
  不回放；三级全失败才 `ok=false` 回放。
- **AC-7（工作区外文件）**：Given 卡片文件不在 VS Code 工作区内，When 点击，Then 走
  `openOutOfWorkspaceDiff`（只用 DSH 轮级记录出 diff、不读盘，spec 010 边界）；失败且未开
  `outOfWorkspaceFileAccess` → `ok=false` + 状态栏出路提示，插件回放。
- **AC-8（坐标缺失降级）**：Given 拿不到 `sessionId` 或 `turn`（老版本 dsh / 无轮标记），
  When 点击文件行，Then reveal 不带 `change` 但仍带 `card:true`，宿主按 P0 git diff 降级
  （不回放、不猜轮次——013 语义：绝不拿别的轮冒充）。
- **AC-9（changes 插件常装）**：Given 模式为 `revealAndOpen`，When 面板激活插件安装流程，
  Then `dsh-vscode-changes` 照常落盘（旧规则仅 diffAndOpen 安装）；Given 模式 `off`，
  Then 不安装（文件链接插件本身也不安装，卡片无接管方）。
- **AC-10（P0 untracked 盲区与 L0 提示）**：Given 目标是 untracked 新文件
  （`git diff --quiet HEAD` 恒返回 0）且轮级返回 `no-text`，When 点击其变更卡片，
  Then `readGitHeadBaseline` 追加 `cat-file -e HEAD:<rel>` 探测——**仅 exit 128**
  （HEAD 中确实没有该对象）判为左侧空 → P0 开出「空 vs 当前」的完整新增 diff，
  不再落 L0；exit 0（真在 HEAD 且无差异）仍 return null、其它错误码保守 null
  （不凭不明错误造 diff）。Given P0 真不可用（已提交无未提交改动 / 非 git 仓库），
  Then 落 L0 打开原文件**且状态栏给出说明**（「与 HEAD 对比也不可用 → 打开原文件」，
  含原因与结果，不静默；无坐标直达 P0 的路径同样提示——该路径 P1 从未弹过提示）。
- **AC-11（shell 改动的轮级 diff：快照兜底）**：Given 该轮改动未经 `write`/`edit`
  intent 钩子（插件回 `no-text`）**且** `summary.snapshot` 带轮开始/结束 git tree id
  （2026-12-10 真机确认 recorder 用 `git write-tree` 写进仓库对象库、`summary.snapshot`
  经公开 `summary(seq)` 暴露），When 点击该文件的变更卡片/链接，Then 插件出口新形态
  `{matched, display, cwd, path, snapshot:{before, after}}`，扩展用
  `git cat-file blob <tree>:<repoRel>`（rev-parse 定位仓库根、路径折算仓库相对）还原
  **两侧全文**并按既有 P1 打开轮次 diff（标题「第 N 轮」，与 DSH 侧栏同源同质）；
  边界：新文件 → before=absent、轮末删除 → after=absent、两侧都 absent（数据不一致）
  → 按 no-text 降级、NUL → binary、>1MiB → oversized、rev-parse/路径出库/读取失败
  → 按 no-text 走既有 P0 → L0，不误报、不崩。老扩展收到新形态按 invalid → P0（回退成立）。
- **AC-12（binary/oversized 旗标与 AC-10 二进制加固）**：Given summary 清单里该文件带
  `binary`/`oversized` 旗标且无自捕获，When 点击，Then 插件直接回 `{binary|oversized}`
  （不再 no-text），扩展按既有语义落 L0 并给对应文案；且 `readGitHeadBaseline` 的
  AC-10 新增分支在按 absent 造 diff 前**先读工作区文件前 8 KiB**——含 NUL（二进制）
  → 返回 null 落 L0 普通打开，**untracked 二进制不再被误开成「空 vs 乱码」diff**
  （AC-10 自身的回归缺口，本轮补齐）。

## 6. 兼容矩阵

| 场景 | 新版 dsh | 旧版 dsh | 说明 |
| --- | --- | --- | --- |
| Windows 本地 | 支持 | 支持 | 卡片取路径/坐标与平台无关 |
| macOS 本地 | 支持 | 支持 | 同上 |
| Linux 本地 | 支持 | 支持 | 同上 |
| WSL Remote | 支持 | 支持 | 同上 |
| Remote-SSH / Dev Containers | 支持 | 支持 | 同上 |
| 系统浏览器打开 DSH（非面板内） | 不适用 | 不适用 | 无宿主 ack，插件惰性，卡片保持 DSH 原行为 |

> 旧版 dsh：卡片结构（`data-changed-files` / `aria-describedby` / `data-chat-turn`）来自
> `dsh-client-ui-deliverables` 的稳定渲染约定；若某版本结构变化，取不到路径时按
  「不接管」处理（回执失败回放），不会误接管。

## 7. 约束（引用宪法）

- 宪法第一条（忠实窗口）：只在既有 click 捕获监听上新增一个匹配分支，不改 DOM、不注入脚本。
- 宪法第三条（禁止静默降级）：三级降级终失败 → `ok=false` 回放 + 状态栏提示（复用 010 文案）。
- 宪法第四条（安全默认）：`card` 只认严格 `true`；`change` 沿用 013 净化（sessionId ≤128、
  turn 正整数 ≤1e6，非法整字段丢弃）；路径仍受工作区内 + `stat` 约束（工作区外走 010 边界）。
- 宪法第五条（兼容不倒退）：协议新增可选布尔 `card`；老中继收到 `card` 会忽略（按无 card 处理
  = 普通文件链接语义），老插件不发 `card`（中继规则不变）——双向回退成立。
- 配置开关：复用 `dshPanel.workspaceFileLinkAction`（`off` = 整体不接管，含卡片）；
  **不新增配置项**。
- 安全：触碰数据流 = webview postMessage（新增 `card` 布尔）+ 路径解析（既有）；无子进程、
  无新落盘（changes 插件是既有落盘逻辑放宽门控）、无 token 参与。

## 8. 失败与提示

| 失败场景 | 用户可见提示（中文文案要点） | 出口动作 |
| --- | --- | --- |
| 轮级数据不可用（重启/未装） | 无单独提示（静默降级 P0 git → L0 打开原文件） | 降级成功即 `ok=true` |
| 三级全失败 | 既有 010 状态栏出路提示 | `ok=false` → 插件回放 → DSH 右侧栏 review |
| 工作区外 + 未开 outOfWorkspaceFileAccess | 既有 010 状态栏（含开关出路） | `ok=false` → 回放 |
| 拿不到 sessionId/turn | 无提示（P0 git diff 仍可用） | `ok=true`（降级） |
| 握手超时 / 面板未加载 | 无 | 2.5s 超时回放（三底线②） |
| 折叠按钮 / 修饰键点击 | 无（不介入） | DSH 原行为 |

## 9. 风险与开放问题

| 风险 / 未知 | 影响 | 应对 / 待验证 |
| --- | --- | --- |
| 卡片 DOM 约定随 dsh 版本变化 | 取不到路径 → 不接管回放（等同现行为） | 只依赖 `data-changed-files`/`aria-describedby`/`data-chat-turn` 三个稳定约定，不绑 hash 类名与本地化文案 |
| header 打开第一个文件与用户预期（全部文件）不符 | 体验分歧 | 已由用户拍板：header = 第一个文件（对齐 DSH openReview(0)） |
| changes 插件常装增加 profile 体积/安装面 | 极小（仅宿主半边，无 client） | 既有幂等落盘逻辑，off 模式仍不装 |
| 多轮累积时 P0 git diff 多显示前轮改动 | 仅在轮级数据不可用时出现 | 三级降级顺序保证 P1 优先；P0 标题含 `head` 可区分 |
| Ctrl 逃生口与 DSH 自身修饰键语义冲突 | 无（DSH 卡片点击不区分修饰键，Ctrl 也开 review） | AC-4 锚定：Ctrl = 不接管 = DSH 原行为 |

## 10. 验证记录

| 日期 | 方式 | 结论 |
| --- | --- | --- |
| 2026-11-30 | `npm test`（全量 27 套 / 1665 项断言；卡片相关：client-sim 94、bridge 58、workspace-file-link 136） | 通过 |
| 2026-12-10 | `npm test`（全量 27 套 / 1669 项断言；补 AC-10：file-link-diff 141→145） | 通过 |
| 2026-12-10 | `npm test`（全量 27 套 / 1689 项断言；补 AC-11/12：dsh-changes-plugin 63→67、file-link-diff 145→161） | 通过 |
| 2026-11-30 | `npm run test:all`（e2e） | 未跑（需本机已装 dsh；本规格未触碰 dsh 运行时契约，仅 webview 消息新增可选布尔 `card`） |
| 2026-11-30 | 实机 F5（Linux 本地 + dsh web 3080） | 待验证：点文件行 → VS Code 开该文件本轮 diff；点 header → 第一个文件 diff；Ctrl 点击 → DSH 右侧栏 review 照常；折叠按钮照常 |
| 2026-12-10 | 快照数据源勘察（DSH recorder 源码 + 实测 `summary.snapshot` 经 `git write-tree` 写进仓库对象库） | AC-11 数据源确认：与 DSH 侧栏轮次修改同源，扩展侧可直接读 |
| 2026-12-10 | 实机浏览器 + git 诊断（Playwright 探 changes-file 路由 / git status/cat-file 实测） | AC-10 根因确认：轮级 `no-text`（shell 改动无 intent）+ untracked 假阴性（`git diff HEAD` 不比较未跟踪文件）两级连败落 L0；TERMS.md P1 直接命中故正常 |

## 11. 变更历史

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-30 | 初稿 | 「已编辑 N 个文件」卡片点击只开 DSH 侧栏 review，需在 VS Code 看本轮 diff，Ctrl 保留原行为 |
| 2026-12-10 | 实机验证补 AC-10：`readGitHeadBaseline` untracked 假阴性修复（`cat-file -e` 探测，仅 128 判新增）+ L0 落空状态栏提示 | 真机「最新文件只打开原文件」：P1 no-text → P0 对 untracked 恒 0 误判 → L0 静默打开，提示与结果不符 |
| 2026-12-10 | 补 AC-11/AC-12：轮级 no-text 时经 `summary.snapshot` 快照 tree 还原两侧全文（shell 改动也能开轮次 diff）；binary/oversized 旗标直落 L0 + AC-10 新增分支二进制加固 | 用户确认 P0 修复后追问「DSH 能看轮次修改、我们为什么只能看 HEAD」：根因是 no-text 丢轮级，而 DSH 侧栏的数据源（轮开始 git 快照）其实经公开 `summary(seq)` 就能拿到 |
