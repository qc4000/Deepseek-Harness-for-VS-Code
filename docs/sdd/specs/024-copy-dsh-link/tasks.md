# 任务清单 024：复制 DSH 链接（标题栏图标 + 命令）

> 顺序：`[test]` → `[impl]`；单项 ≤ 半个工作日。

## 阶段 1 · 纯逻辑（先红后绿）

- [x] `[test]` 创建 `test/copy-link.test.js` 骨架（vscode 桩 + `ok()`）
      —— 判据：`node test/copy-link.test.js` 能跑到第一断言
- [x] `[test]` AC-5：`copyDshLinkToClipboard` 成功/失败/空地址/clipboard 缺失分支
      —— 判据：当前失败（红）
- [x] `[impl]` 实现 `copyDshLinkToClipboard(deps)`（可注入 resolve/write，reason 脱敏）
      —— 判据：上述变绿

## 阶段 2 · 命令与标题栏菜单

- [x] `[test]` AC-1：`view/title` 按 `@N` 升序为「原顺序 + copyLink 紧跟 openInBrowser」
      （`@1..@5` 全显式、个位序号、恰好五项） —— 判据：红
- [x] `[test]` AC-2/AC-3：`copyDshLinkCmd` 成功 `showInformationMessage`（含「已复制」）、
      失败 `showErrorMessage`（含出路 + `token=` 脱敏） —— 判据：红
- [x] `[test]` AC-4：`extension.js` 无 `dsh-copy-link`、面板 HTML 无复制按钮
      —— 判据：红（按钮初版在工具条）
- [x] `[impl]` `activate()` 注册 `dshPanel.copyLink`；`package.json` 加
      `view/title` 菜单项与 `$(copy)` 图标 —— 判据：绿
- [x] `[impl]` `package.nls.json` / `package.nls.zh.json` 补 `cmd.dshPanel.copyLink.title`
      —— 判据：`bilingual-ui` 清单键集断言绿
- [x] `[impl]` 按用户反馈两轮收敛：去文字 span → 移出工具条进标题栏；
      删除 webview 按钮/消息链路（`dsh-copy-link*`、`notifyCopyLinkFailure`）
      —— 判据：AC-4 断言绿，`npm test` 全绿
- [x] `[impl]` 修复顺序回归：原四项裸 `navigation` 靠标题平局排序，显式 `@` 后曾按声明顺序
      重排 → 五项全显式 `@1..@5` 锁定「原顺序 + copyLink 插后」 —— 判据：`copy-link` [1] 绿

## 阶段 3 · 双语守卫与回归

- [x] `[test]` `bilingual-ui.test.js` [6] 补 AC-7 断言（清单键集覆盖 + 面板 HTML 无复制按钮
      的反向断言，024 已移至标题栏） —— 判据：红 → 补断言后绿
- [x] `[test]` `TMPDIR=/tmp npm test` 全量绿（26 既有套 + 新套）
      —— 判据：输出「全部通过：N 项断言 ✓」

## 阶段 4 · 文档（发布任务需维护者确认，不自动执行）

- [x] `[docs]` `docs/TESTING.md` 测试地图补 `copy-link.test.js` 行
- [x] `[docs]` `README.md` 常用命令表补 `dshPanel.copyLink`（若涉及）
- [x] `[docs]` `024/spec.md` 状态改 `implemented` + 验证记录回填
- [ ] `[docs]` `CHANGELOG.md` / `package.json` 版本号 / tag —— **需维护者确认**

## 验收对齐

| AC | 覆盖任务 | 套件 |
| --- | --- | --- |
| AC-1 | 阶段 2 | `copy-link.test.js` [1] |
| AC-2 | 阶段 2 | `copy-link.test.js` [3] |
| AC-3 | 阶段 1/2 | `copy-link.test.js` [4][5] |
| AC-4 | 阶段 2 | `copy-link.test.js` [2] |
| AC-5 | 阶段 1/2 | `copy-link.test.js` [5][6] + `bilingual-ui` |
| AC-6 | 阶段 2 | `copy-link.test.js` [2] 对照组 |
| AC-7 | 阶段 3 | `bilingual-ui.test.js` [6] |
| AC-8 | 阶段 3 | 既有不回归断言 |

## 例外与决策记录

- B 方案（带 token 浏览器地址）由用户在方案阶段确认；剪贴板含令牌为已接受取舍。
- 复制一律走宿主 `vscode.env.clipboard`，不依赖 webview 顶层 `navigator.clipboard`
  （可用性未知，避开 microsoft/vscode#182642 同类风险）。
- **位置三轮收敛（用户反馈）**：工具条内文字按钮 → 纯图标 → 移到标题栏
  `view/title`（`navigation@2`，紧跟「在浏览器中打开」@1）；webview 消息链路随之整体删除
  （比按钮版更简单：地址全程不进页面）。
- **顺序回归修复（用户反馈）**：显式 `@` 序号若按 package.json 声明顺序编号会打乱
  原标题平局排序 → 以「原渲染顺序」为准重编 `@1..@5`。
