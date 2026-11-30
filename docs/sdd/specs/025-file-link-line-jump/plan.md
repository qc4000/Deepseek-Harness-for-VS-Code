# 技术方案 025：文件链接按行号打开

| 项 | 内容 |
| --- | --- |
| 规格 | [spec.md](spec.md)（状态：implementing） |
| 负责人 | @maintainer |
| 更新 | 2026-11-27 |

## 1. 方案概述

在既有「文件链接三段链路」（插件 click 捕获 → webview 中继 → 扩展宿主）上**新增一个可选字段 `line`**：
插件侧新增纯函数 `parsePathLine()` 把 `path:12` / `path#L12` 形状剥成 `{path, line}`（起始行），
button 分支从 title+文字组合解析、anchor 分支先剥行号再走既有 scheme 检查（修复白屏根因）；
中继只透传合法正整数；宿主收到 `line` 时改用 `openTextDocument + showTextDocument({selection})`
打开并选中该行，且**跳过一切 diff 分支**。不带行号的输入走原路径，行为零变化。

```
点击(fileLink button / 本地 <a href>) → parsePathLine() → reveal{path,line} → 中继净化转发
  → revealWorkspaceTarget(line) → 定位 + vscode.open 跳行(不开 diff) → reveal-result → 插件按回执回放/收口
```

## 2. 影响面

| 文件 / 函数 | 改动性质 | 触碰安全数据流 | 对应 AC |
| --- | --- | --- | --- |
| `dsh-plugins/dsh-vscode-file-links/lib/client.js`：`parsePathLine`（新）、`pathOfButton`→`linkTargetOfButton`、`anchorTargetPath`、`requestReveal`、`onClickCapture` | 修改 | webview postMessage（新增 `line` 字段） | AC-1/2/4/6 |
| `extension.js` `buildIframeHtml` 中继 `reveal` 分支 | 修改 | webview 消息净化 | AC-5 |
| `extension.js` `revealWorkspaceTarget` + 新纯函数 `sanitizeLinkLine` / 打开跳行 | 修改 | 路径（既有）+ 新字段净化 | AC-3/5/7 |
| `dsh-plugins/dsh-vscode-file-links/package.json` 版本 0.2.9 → 0.3.0 | 修改 | 否 | AC-6（覆盖安装） |
| `test/file-link-client-sim.test.js`、`test/file-link-bridge.test.js`、`test/workspace-file-link.test.js` | 修改（补断言） | — | 全部 |
| `README.md`（已知限制行号一句删除）、`docs/TESTING.md` 测试地图、`dsh-plugins/.../AGENTS.md` 协议字段表 | 更新 | — | — |

## 3. 契约变更与兼容

| 契约 | 新形态 | 旧形态 / 回退 | 探测方式 |
| --- | --- | --- | --- |
| 插件 → 中继 `reveal` 消息 | 新增可选 `line?: 正整数` | 老插件不发 `line` → 宿主按无行号打开（025 前行为） | 字段缺省即旧语义 |
| 中继 → 宿主 `dsh-reveal-path` | 新增可选 `line`（净化后） | 老宿主忽略未知字段 → 打开但不跳行 | 双向天然回退，无需探测 |
| 宿主打开方式（仅带 line 时） | `openTextDocument` + `showTextDocument({selection})` | 无 line 仍走 `vscode.open`（005/001 原样） | `line === undefined` 分支 |
| diff 分支（带 line 时） | 跳过（不取轮坐标、不开 diff） | 无 line 的链接 diff 行为不变（005 AC 不倒退） | 握手 `ack.diff` 不变 |

> 「无回退」项：无。全部为可选字段 + 分支，失败面与 025 之前重合。

## 4. 状态与并发

| 状态 | 位置（内存 / globalState） | 谁置位 | 谁清理 | 失效策略 |
| --- | --- | --- | --- | --- |
| `pending[token]`（插件侧等待回执） | 内存 | `requestReveal` | 回执 / 超时 / 卸载 | 既有 2.5s / 6s 超时回放 |

并发去重：沿用既有 `pending` Map + token；`line` 只是消息字段，不引入新状态。

## 5. 安全审查

- [x] 进入 `spawn`/`exec` 的值：本规格不触碰子进程
- [x] webview CSP 未放宽；无新插值；中继仍是既有 nonce 脚本内改一处分支
- [x] `postMessage` 校验 `origin` + `source` 不变；`line` 双重净化（中继 + 宿主）：`Number.isInteger`、`1 ≤ line ≤ 100000000`，非法整字段丢弃
- [x] 文件系统访问仍限工作区内且 `stat` 成功（`resolveWorkspaceTarget` 不动）
- [x] token / Cookie 不进日志、错误消息与落盘（不触碰）
- [x] 新增外部输入 `line` 已列入 `test/file-link-bridge`（净化断言）与 `test/workspace-file-link`（宿主降级断言）

## 6. 测试策略（先红后绿）

| 层 | 套件 | 要加的断言（映射 AC） |
| --- | --- | --- |
| L1 纯函数 | `test/workspace-file-link.test.js` | AC-4（`parsePathLine` 经插件源码断言）、AC-5（宿主 `line` 净化/降级）、AC-7 |
| L2 协议 | `test/file-link-bridge.test.js` | AC-5（中继透传/丢弃）、AC-3（带 line 不透传 change） |
| L3 仿真 | `test/file-link-client-sim.test.js` | AC-1、AC-2、AC-6（anchor 接管、line 字段、无 change、不接管回归） |
| L4 e2e | `test/e2e-real-dsh.test.js` | 不新增（渲染结构由真机 F5 手验代替，见 spec §10） |

- 必跑：`npm test`；涉及 dsh 契约：`npm run test:all`。
- 手验：F5 → 面板内点击形态 A（`test/a.js:273` 按钮）与形态 B（`package.json:348` 链接）→ 编辑器跳到对应行、无 diff 标签、面板不白屏。

## 7. 实施步骤

1. 纯逻辑：`parsePathLine`（client.js，ES5）+ `sanitizeLinkLine`（extension.js，挂 `__internals`）——先红后绿。
2. 插件接线：`linkTargetOfButton`（title 优先剥行号，文字剥行号兜底）、`anchorTargetPath` 剥行号后再 scheme 检查、`requestReveal` 带 `line`、带 line 不取 change。
3. 中继：`reveal` 分支透传净化后的 `line`；`dsh-reveal-path` 组装时带上。
4. 宿主：`revealWorkspaceTarget` 带 line → 定位 + 打开跳行（`selection` Range），跳过 diff 与 out-of-workspace diff 分支。
5. 插件版本 0.3.0（package.json 单一源头 + client.js `PLUGIN_VERSION` 同步）。
6. 文档：README 已知限制行、测试地图、插件 AGENTS 协议字段表、spec 验证记录。

## 8. 回退方案

| 层级 | 手段 | 触发条件 |
| --- | --- | --- |
| 功能 | `dshPanel.workspaceFileLinkAction = off`（既有） | 用户整体关闭接管 |
| 代码 | `line` 全链路可选字段：任一端不识别即自动按无行号打开（025 前行为） | 新旧版本混装 |
| 发布 | 补丁版本回退 | 线上故障 |

## 9. 被否方案与原因

| 方案 | 否决原因 |
| --- | --- |
| 用 `#L12` 单独协议字段（`anchorLine`） | DSH 两种形状（`:12` / `#L12`）语义相同，统一 `line` 字段更简单 |
| 带行号链接仍走 diff、只是额外跳行 | 用户明确「不需要展示它的 diff」；且 diff 是并排视图，与「跳到那一行」目标冲突 |
| 宿主从 `path` 字符串再剥一次行号 | 行号解析应在插件侧一次完成（DSH `Fp()` 同构），宿主只信净化后的 `line` 字段，职责单一 |
| 拦截 DSH 的 `openResource` 请求改写 | 违反忠实窗口红线（不注入、不改 DOM、不拦 DSH 交互） |

## 10. 开放问题

- 若某 DSH 版本把形态 B 渲染成带 class 的 button（`Fp()` 修复 canParse），则自动并入形态 A 路径——两条路径都支持，无需改动。
