# 技术方案 026：变更卡片点击在 VS Code 打开本轮 diff

| 项 | 内容 |
| --- | --- |
| 规格 | [spec.md](spec.md)（状态：implementing） |
| 负责人 | @maintainer |
| 更新 | 2026-11-30 |

## 1. 方案概述

在文件链接插件的既有 click 捕获里新增「变更卡片」分支：命中 `data-changed-files` 卡片内的
header/文件行按钮时，取隐藏 `span` 的绝对路径 + `data-chat-turn` 轮坐标 + uiSession 会话 id，
沿用既有 `reveal` 协议多带一个 `card:true` 布尔与 `change` 坐标；中继为 card 放宽 change
透传规则（不再要求 diffAndOpen 模式）；宿主见 `card:true` 就无条件走既有
`openDiffFor`（P1 轮级 → P0 git → L0 打开原文件三级降级），失败回执回放 = DSH 原行为。
一条协议两处用，握手/回放/修饰键逃生口全部现成。

```
P1 no-text（shell 改动）→ 插件出口 summary.snapshot{before,after} tree id
  → 扩展 git cat-file blob 还原两侧全文 → 既有 P1 打开轮次 diff（与 DSH 侧栏同源）
  → 任一步失败按 no-text 走既有 P0 → L0
```

```
点击卡片(header/row) → [data-changed-files] + 排除 aria-expanded
  → 路径(aria-describedby→hidden span) + turn(data-chat-turn) + sessionId(uiSession)
  → reveal{path, change:{sessionId,turn}, card:true}   ← 中继：card 时也透传 change
  → 宿主 card 分支：openDiffFor(uri, change)（P1→P0→L0）
  → 工作区外 → openOutOfWorkspaceDiff（010 边界，不读盘）
  → 全失败 → ok=false → 回放 → DSH 右侧栏 review（Ctrl 同路）
```

## 2. 影响面

| 文件 / 函数 | 改动性质 | 触碰安全数据流 | 对应 AC |
| --- | --- | --- | --- |
| `dsh-plugins/dsh-vscode-file-links/lib/client.js`：`changedFilesCardOf`/`cardPathOf`/`cardCoords`（新）、`onClickCapture` 卡片分支、`requestReveal` 加 `card` 参数 | 修改 | webview postMessage（新增 `card` 布尔） | AC-1/2/3/4/8 |
| `extension.js` `buildIframeHtml` 中继：change 透传条件放宽（`diffAndOpen \|\| card`）、`reveal.card` | 修改 | webview 消息净化（`card` 只认严格 true） | AC-5 |
| `extension.js` `handleWebviewMessage`：`dsh-reveal-accepted` 对 card 也发（P1 取数可能超 2.5s） | 修改 | 否 | AC-6 |
| `extension.js` `revealWorkspaceTarget`：card 分支（目标内 → `openDiffFor`；目标外 → `openOutOfWorkspaceDiff` 优先） | 修改 | 路径（既有） | AC-6/7 |
| `extension.js` `shouldInstallChangesPlugin()`（新纯函数）+ `ensureDshPlugins` 门控放宽 + 导出 | 修改 | 否 | AC-9 |
| `dsh-plugins/dsh-vscode-file-links/package.json` 版本 0.3.0 → 0.4.0 | 修改 | 否 | — |
| `extension.js` `readGitHeadBaseline`：`diff --quiet` 返回 0 时追加 `cat-file -e HEAD:<rel>` 探测（仅 128 → absent）；`openDiffFor` P0 失败落 L0 处补状态栏提示 | 修改（AC-10，实机回归修复） | 子进程（既有 git 调用追加一条） | AC-10 |
| `test/file-link-diff.test.js` | 修改（补断言） | — | AC-10 |
| `dsh-plugins/dsh-vscode-changes/lib/index.js` `handle()`：no-text 前先短路 binary/oversized 旗标、再出口 `snapshot` 形态（cwd/path/tree id） | 修改 | 否（新增只读出口） | AC-11/12 |
| `extension.js` `materializeSnapshotSides`/`resolveTurnChangeBody`（新）：rev-parse + `cat-file -s/blob` 还原两侧 → 喂既有 `parseTurnChangeResponse`；`parseTurnChangeResponse` 认 `binary`/`oversized` 旗标；`readGitHeadBaseline` AC-10 分支加前 8 KiB NUL 加固 | 修改 | 子进程（既有 git runner） | AC-11/12 |
| `dsh-plugins/dsh-vscode-changes/package.json` 版本 0.2.7 → 0.2.8 | 修改 | 否 | AC-11（覆盖安装） |
| `test/dsh-changes-plugin.test.js`、`test/file-link-diff.test.js` | 修改（补断言） | — | AC-11/12 |
| `test/file-link-client-sim.test.js`、`test/file-link-bridge.test.js`、`test/workspace-file-link.test.js` | 修改（补断言） | — | 全部 |
| `README.md` / `docs/TESTING.md` / 插件 `AGENTS.md` / spec 验证记录 | 更新 | — | — |

## 3. 契约变更与兼容

| 契约 | 新形态 | 旧形态 / 回退 | 探测方式 |
| --- | --- | --- | --- |
| 插件 → 中继 `reveal` | 新增可选 `card?: true` | 老插件不发 `card` → 中继规则不变 | 字段缺省即旧语义 |
| 中继 change 透传条件 | `diffAndOpen \|\| card === true` | 老中继只认 diffAndOpen → card 的 change 被丢，宿主降级 P0 git（不崩） | 双向天然回退 |
| 宿主 card 分支 | `msg.card === true` → `openDiffFor` | 老宿主忽略 `card` → 按普通文件链接语义处理（打开原文件） | 布尔严格 true |
| changes 插件门控 | `shouldInstallChangesPlugin()` = `fileLinkAction() !== 'off'` | 旧门控 `isDiffMode(...)`；回退 = P0 git diff（AC-6 已含） | 纯函数可测 |

> 「无回退」项：无。全部为可选字段/分支，失败面与 026 之前重合或更优（多装一个既有插件）。

## 4. 状态与并发

| 状态 | 位置（内存 / globalState） | 谁置位 | 谁清理 | 失效策略 |
| --- | --- | --- | --- | --- |
| `pending[token]`（插件侧等待回执） | 内存 | `requestReveal` | 回执 / 超时 / 卸载 | 既有 2.5s / 6s 超时回放 |

并发去重：沿用既有 `pending` Map + token；`card` 只是消息字段，不引入新状态。

## 5. 安全审查

- [x] 进入 `spawn`/`exec` 的值：本规格不触碰子进程（changes 插件是既有落盘逻辑）
- [x] webview CSP 未放宽；无新插值；中继仍在既有 nonce 脚本内改一处分支
- [x] `postMessage` 校验 `origin` + `source` 不变；`card` 只认严格 `true`（防字符串/对象注入）；
  `change` 沿用 013 净化（sessionId ≤128、turn 正整 ≤1e6，非法整字段丢弃）
- [x] 文件系统访问仍限工作区内且 `stat` 成功；工作区外走 010 边界（不读盘）
- [x] token / Cookie 不进日志、错误消息与落盘（不触碰）
- [x] 新增外部输入 `card` 已列入 `test/file-link-bridge`（净化断言）与 client-sim（行为断言）

## 6. 测试策略（先红后绿）

| 层 | 套件 | 要加的断言（映射 AC） |
| --- | --- | --- |
| L1 纯函数 | `test/workspace-file-link.test.js` | AC-9（`shouldInstallChangesPlugin` 门控）、AC-6/7（宿主 card 分支） |
| L1 git 基线 | `test/file-link-diff.test.js` | AC-10（untracked 假阴性 → absent、错误码保守 null、L0 落空提示 ×2） |
| L1 快照还原 | `test/file-link-diff.test.js` | AC-11（`materializeSnapshotSides`/`resolveTurnChangeBody`：新文件/删除/两侧 absent/NUL/超大/出库/rev-parse 失败）、AC-12（binary 旗标 → L0、NUL 加固） |
| L2 插件出口 | `test/dsh-changes-plugin.test.js` | AC-11（snapshot 形态出口）、AC-12（binary/oversized 旗标短路） |
| L2 协议 | `test/file-link-bridge.test.js` | AC-5（card 时非 diff 模式也透传 change/card；非 card 且非 diff 模式仍丢 change）、`card` 非 true 丢弃 |
| L3 仿真 | `test/file-link-client-sim.test.js` | AC-1/2/3/4/8（行接管、header 取首行、折叠不接管、修饰键不接管、无坐标降级） |
| L4 e2e | `test/e2e-real-dsh.test.js` | 不新增（卡片 DOM 结构由真机 F5 手验代替，见 spec §10） |

- 必跑：`npm test`；涉及 dsh 套件：`npm run test:all`。
- 手验：F5 → 点文件行 → VS Code 开该文件本轮 diff；点 header → 第一个文件 diff；
  Ctrl 点击 → DSH 右侧栏 review；折叠按钮照常展开。

## 7. 实施步骤

1. 纯逻辑：`shouldInstallChangesPlugin()`（extension.js，挂 `__internals`）+ 门控替换——先红后绿。
2. 插件接线：`changedFilesCardOf`（`closest('[data-changed-files]')`）、`cardPathOf`
   （`aria-describedby` → `getElementById` → 隐藏 span；header 兜底取第一个文件行）、
   `cardCoords`（不 gated on diffMode 的坐标提取）、`onClickCapture` 卡片分支
   （排除 `aria-expanded` 折叠按钮）、`requestReveal` 加 `card`。
3. 中继：change 透传条件 `diffAndOpen || data.card === true`；`reveal.card` 严格 true 转发；
   `dsh-reveal-accepted` 对 card 也发。
4. 宿主：`revealWorkspaceTarget` card 分支（内 → `openDiffFor`；外 → `openOutOfWorkspaceDiff` 优先）。
5. 插件版本 0.3.0 → 0.4.0（package.json 单一源头 + `PLUGIN_VERSION` 同步）。
6. 文档：README、测试地图、插件 AGENTS 协议表、spec 验证记录。

## 8. 回退方案

| 层级 | 手段 | 触发条件 |
| --- | --- | --- |
| 功能 | `dshPanel.workspaceFileLinkAction = off`（既有） | 用户整体关闭接管（卡片回到 DSH 原行为） |
| 代码 | `card` 全链路可选布尔：任一端不识别即按普通文件链接/原行为处理 | 新旧版本混装 |
| 发布 | 补丁版本回退 | 线上故障 |

## 9. 被否方案与原因

| 方案 | 否决原因 |
| --- | --- |
| 新建独立插件（dsh-vscode-turn-card） | 握手/中继分支/宿主分支/回放全部要重写一遍，且两插件并发接管同一 click 需要协调；文件链接插件本就管「点击 → VS Code 打开」，加一个分支最小 |
| 按 seq 调 DSH 原生 `/api/changes.diff` | seq 不在 DOM（只有 React props），拿不到；且要绕 DSH 鉴权路由。自家 changes 插件按 turn 查，坐标齐且已测 |
| header 打开全部文件的 diff | N 个文件 = N 个标签页，噪音大；用户已拍板对齐 DSH `openReview(0)`（第一个文件） |
| 卡片点击跟随 `workspaceFileLinkAction` 模式 | 卡片语义就是「查看改动」，revealAndOpen 下只打开原文件违背卡片本义；用户已拍板始终接管（off 除外） |
| 在 DSH 前端 `openResource` 层拦截改写 | 违反忠实窗口红线（不注入、不改 DOM、不拦 DSH 交互） |

## 10. 开放问题

- 若某 dsh 版本把绝对路径从 `aria-describedby` 移走 → `cardPathOf` 返回空 → 不接管回放
  （等同现行为），需真机验证（spec §10 手验项）。
