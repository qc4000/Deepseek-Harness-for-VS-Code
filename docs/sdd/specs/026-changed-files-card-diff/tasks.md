# 任务清单 026：变更卡片点击在 VS Code 打开本轮 diff

> 用法：任务按「先红后绿」排序；每完成一项把 `[ ]` 改成 `[x]` 并在 PR 里贴 `npm test` 结果。
> 粒度：单项 ≤ 半个工作日。`[P]` 表示与相邻任务无依赖、可并行。`[test]` 必须先于对应 `[impl]` 合入。

## 阶段 0 · 准备（基础设施）

- [x] `[impl]` `shouldInstallChangesPlugin()` 落位（extension.js）并挂 `module.exports.__internals` —— 判据：测试可直接取到
- [x] `[test]` 三套既有骨架确认可跑（`npm run test:one -- file-link` / `workspace-file-link`） —— 判据：当前基线绿

## 阶段 1 · 纯逻辑（L1）

- [x] `[test]` AC-9：`shouldInstallChangesPlugin` 门控（非 off → true；off → false） —— 判据：当前失败（红）
- [x] `[impl]` `ensureDshPlugins` 门控替换为 `shouldInstallChangesPlugin()` —— 判据：上一条变绿
- [x] `[test]` AC-6/7 宿主 card 分支：`revealAndOpen` 模式 + `card:true` → 执行 `vscode.diff`（不走普通打开）；轮级失败降级 P0/L0；工作区外 → `openOutOfWorkspaceDiff` 优先 —— 判据：红
- [x] `[impl]` `revealWorkspaceTarget` card 分支 + `handleWebviewMessage` 对 card 发 `dsh-reveal-accepted` —— 判据：绿

## 阶段 2 · 协议（L2）

- [x] `[test]` AC-5 中继：`card:true` 时非 diff 模式也透传 `change` 与 `card`；非 card 且非 diff 模式仍丢 change（005 不倒退）；`card` 非严格 true 丢弃（`'true'`/`1`/`{}`） —— 判据：红
- [x] `[impl]` `buildIframeHtml` 中继：change 条件 `diffAndOpen || data.card === true`、`reveal.card` 转发 —— 判据：绿

## 阶段 3 · 页面侧 / 插件（L3）

- [x] `[test]` AC-1 文件行接管：隐藏 span 路径 + `change{sessionId,turn}` + `card:true`、preventDefault/stopPropagation、回执 ok 不回放 —— 判据：红
- [x] `[test]` AC-2 header 取第一个文件行路径（多文件 header 无 `aria-describedby`）；单文件 header 自带 describedby 同逻辑 —— 判据：红
- [x] `[test]` AC-3 折叠按钮（`aria-expanded`）不接管；AC-4 修饰键不接管；AC-8 无坐标 → 无 `change` 但有 `card:true` —— 判据：红
- [x] `[test]` AC-5 反向回归：无行号/普通文件链接、外部链接、锚点、off、超时回放 —— 判据：既有断言保持绿
- [x] `[impl]` `client.js`：`changedFilesCardOf`/`cardPathOf`/`cardCoords` + `onClickCapture` 卡片分支 + `requestReveal` 加 `card`（ES5 风格） —— 判据：全绿
- [x] `[impl]` 插件版本 0.3.0 → 0.4.0（`package.json` 单一源头 + `PLUGIN_VERSION` 同步） —— 判据：扩展识别并覆盖安装（版本一致性断言）

## 阶段 3.5 · AC-10 实机回归修复（2026-12-10 并入本版）

- [x] `[test]` AC-10 红：`file-link-diff` 补 untracked（diff 0 + cat-file 128 → absent）、错误码保守 null、L0 落空提示 ×2 —— 判据：先红（L0 提示断言命中）
- [x] `[impl]` `readGitHeadBaseline` 追加 `cat-file -e HEAD:<rel>` 探测（仅 128 判新增，其余保守 null） —— 判据：untracked 断言变绿
- [x] `[impl]` `openDiffFor` P0 失败落 L0 处补状态栏提示（原因 + 结果，双语） —— 判据：L0 提示 ×2 变绿
- [x] `[impl]` 真机诊断：Playwright 探 `changes-file` 路由（no-text 模式）+ git status/cat-file 实测确认根因 —— 判据：spec §1 记录根因链

## 阶段 3.6 · AC-11/12 轮级快照兜底（2026-12-10 并入本版）

- [x] `[test]` AC-11/12 红：`dsh-changes-plugin` 补 snapshot 形态出口 + binary/oversized 旗标短路；`file-link-diff` 补 `materializeSnapshotSides`/`resolveTurnChangeBody` 边界（新文件/删除/双 absent/NUL/超大/出库/rev-parse 失败）+ binary 旗标 → L0 + NUL 加固 —— 判据：先红
- [x] `[impl]` 插件 `handle()`：no-text 前短路旗标、出口 `{cwd, path, snapshot}` 形态 —— 判据：插件断言变绿
- [x] `[impl]` 扩展 `materializeSnapshotSides` + `resolveTurnChangeBody` 接进 `fetchTurnChange`；`parseTurnChangeResponse` 认 binary/oversized 旗标；`readGitHeadBaseline` AC-10 分支 NUL 加固 —— 判据：扩展断言变绿
- [x] `[impl]` 插件版本 0.2.7 → 0.2.8（package.json） —— 判据：扩展自动覆盖安装
- [x] `[docs]` 插件头注释数据源说明更新（no-text → 快照兜底优先）

## 阶段 4 · 文档与发布

- [x] `[docs]` `docs/TESTING.md` 测试地图补行/更新断言数 —— 判据：与套件输出一致
- [x] `[docs]` `README.md`：文件链接章节补卡片点击行为与 Ctrl 逃生口 —— 判据：与实现一致
- [x] `[docs]` `dsh-plugins/dsh-vscode-file-links/AGENTS.md` 协议字段表补 `card` —— 判据：与代码一致
- [ ] `[docs]` `spec.md` 状态改 `implemented`，补「验证记录」（套件 + 断言数 + 实机结论）
- [ ] `[docs]` `CHANGELOG.md` + `package.json` 版本号 —— **待维护者确认后执行（红线）**

## 验收对齐

| AC | 覆盖任务 | 套件 |
| --- | --- | --- |
| AC-1 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-2 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-3 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-4 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-5 | 阶段 2 / 3 | `file-link-bridge.test.js` + `file-link-client-sim.test.js` |
| AC-6 | 阶段 1 | `workspace-file-link.test.js` |
| AC-7 | 阶段 1 | `workspace-file-link.test.js` |
| AC-8 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-9 | 阶段 1 | `workspace-file-link.test.js` |

## 例外与决策记录

- header 语义与接管范围由用户 2026-11-30 拍板：header = 第一个文件（对齐 DSH `openReview(0)`）；
  始终接管 + changes 插件常装（off 除外）。
- AC-9 的门控测试走新纯函数 `shouldInstallChangesPlugin()`（不测 `ensureDshPlugins` 全流程——
  它绑定真实 profile 路径，沿用 `shouldInstallClipboardPlugin` 的既有可测性模式）。
- 阶段 4 的 CHANGELOG/版本号/tag 按仓库红线**待维护者确认**，不在本轮自动执行。
