# 任务清单 025：文件链接按行号打开

> 用法：任务按「先红后绿」排序；每完成一项把 `[ ]` 改成 `[x]` 并在 PR 里贴 `npm test` 结果。
> 粒度：单项 ≤ 半个工作日。`[P]` 表示与相邻任务无依赖、可并行。`[test]` 必须先于对应 `[impl]` 合入。

## 阶段 0 · 准备（基础设施）

- [x] `[impl]` `sanitizeLinkLine()`（extension.js）落位并挂 `module.exports.__internals` —— 判据：测试可直接取到
- [x] `[impl]` `parsePathLine()`（client.js，ES5）作为插件内纯函数 —— 判据：`node --check` 通过
- [x] `[test]` 三套既有骨架确认可跑（`npm run test:one -- file-link` / `workspace-file-link`） —— 判据：当前基线绿

## 阶段 1 · 纯逻辑（L1）

- [x] `[test]` AC-4：`parsePathLine` 正面（`:12` / `:12:34` / `:12-20` / `#L12` / `#L12-L20` → 起始行 + 剥后缀）—— 判据：当前失败（红）
- [x] `[impl]` 实现 `parsePathLine`（对齐 DSH `Fp()` 与宿主 `stripLinkLineSuffix` 形状） —— 判据：上一条变绿
- [x] `[test]` AC-4 负面（`a.ts` 无行号、`https://x/y:12`、`mailto:`、`#sec`、空串 → 不产生行号/不误剥） —— 判据：红
- [x] `[impl]` 负面收敛（外部 scheme 与锚点不剥、不接管） —— 判据：绿
- [x] `[test]` AC-5 宿主侧：`sanitizeLinkLine` 非法值（0/负/小数/NaN/Infinity/字符串/超 1e8）全丢弃、合法值原样 —— 判据：红
- [x] `[impl]` 宿主净化接线（`revealWorkspaceTarget` 入口） —— 判据：绿

## 阶段 2 · 宿主接入（L2）

- [x] `[test]` AC-5 中继：`reveal.line` 合法透传 / 非法整字段丢弃（`test/file-link-bridge.test.js`） —— 判据：红
- [x] `[impl]` `buildIframeHtml` 中继 `reveal` 分支透传净化后的 `line` —— 判据：绿
- [x] `[test]` AC-3：带 line 的 `dsh-reveal-path` 不走 diff（不执行 `vscode.diff`、不取轮级数据），改为「定位 + 打开跳行」（selection 断言） —— 判据：红
- [x] `[test]` AC-3 反向：无 line 的链接在 `diffAndOpen` 下仍走 diff（005 不倒退） —— 判据：既有断言保持绿
- [x] `[impl]` `revealWorkspaceTarget` 带 line 分支（`openTextDocument` + `showTextDocument({selection})`，跳过 diff / out-of-workspace diff） —— 判据：绿
- [x] `[test]` AC-7：带 line 但文件不在工作区 → 回执 ok=false + 状态栏出路提示（复用既有断言通道） —— 判据：红→绿

## 阶段 3 · 页面侧 / 插件（L3）

- [x] `[test]` AC-1：形态 A 按钮（title 纯路径 + 文字带 `:273`）→ reveal 含 `path`+`line`、无 `change`（`test/file-link-client-sim.test.js`） —— 判据：红
- [x] `[test]` AC-2：形态 B `<a href="package.json:348">` 被接管（preventDefault + stopPropagation + reveal 含 line） —— 判据：红
- [x] `[test]` AC-6 回归：无行号 button/anchor、外部链接、修饰键、off、超时回放 —— 判据：既有断言保持绿
- [x] `[impl]` `client.js`：`linkTargetOfButton` / `anchorTargetPath` 剥行号接线、`requestReveal` 带 `line`、带 line 不取 change（ES5 风格） —— 判据：全绿
- [x] `[impl]` 插件版本 0.2.9 → 0.3.0（`package.json` 单一源头 + `PLUGIN_VERSION` 同步） —— 判据：扩展识别并覆盖安装（`workspace-file-link` 版本一致性断言）

## 阶段 4 · 文档与发布

- [x] `[docs]` `docs/TESTING.md` 测试地图补行/更新断言数 —— 判据：与套件输出一致
- [x] `[docs]` `README.md`：删除「已知限制：行号不参与定位」、行号链接行为说明 —— 判据：与实现一致
- [x] `[docs]` `dsh-plugins/dsh-vscode-file-links/AGENTS.md` 协议字段表补 `line` —— 判据：与代码一致
- [ ] `[docs]` `spec.md` 状态改 `implemented`，补「验证记录」（套件 + 断言数 + 实机结论）
- [ ] `[docs]` `CHANGELOG.md` + `package.json` 版本号 —— **待维护者确认后执行（红线）**

## 验收对齐

| AC | 覆盖任务 | 套件 |
| --- | --- | --- |
| AC-1 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-2 | 阶段 3 | `file-link-client-sim.test.js` |
| AC-3 | 阶段 2 | `file-link-bridge.test.js` + `workspace-file-link.test.js` |
| AC-4 | 阶段 1 | `file-link-client-sim.test.js`（`parsePathLine` 经源码仿真） |
| AC-5 | 阶段 1 / 2 | `workspace-file-link.test.js` + `file-link-bridge.test.js` |
| AC-6 | 阶段 3 | `file-link-client-sim.test.js`（既有回归） |
| AC-7 | 阶段 2 | `workspace-file-link.test.js` |

## 例外与决策记录

- AC-4 的 `parsePathLine` 测试放在 client-sim（用仿 `document`/`window` 环境跑真实插件源码），不新建套件——与既有文件链接测试分层一致。
- 阶段 4 的 CHANGELOG/版本号/tag 按仓库红线**待维护者确认**，不在本轮自动执行。
