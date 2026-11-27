# 技术方案 024：复制 DSH 链接（标题栏图标 + 命令）

| 项 | 内容 |
| --- | --- |
| 规格 | [spec.md](spec.md)（状态：implemented） |
| 负责人 | @Vithrive |
| 更新 | 2026-11-27 |

## 1. 方案概述

复制地址必须在宿主侧解析（`resolveBrowserUrl()` 是 async 且依赖认证代理/令牌状态），
按钮定为 **VS Code 标题栏 `view/title` 图标**（用户两轮反馈：去文字 → 移到「在浏览器中打开」后面），
原生菜单项直接执行命令，**全程不经过 webview**：

```
标题栏图标 / 命令面板 → dshPanel.copyLink → copyDshLinkCmd()
                     → copyDshLinkToClipboard()
                        → resolveBrowserUrl() → vscode.env.clipboard.writeText(url)
                     → showInformationMessage（成功）/ showErrorMessage（失败，含出路）
```

菜单顺序：五项全显式 `group: navigation@N`（注册时拆为 group=`navigation` + order=N，按 order 升序）——
`openInBrowser@1 → copyLink@2 → openInTab@3 → refresh@4 → restart@5`，即原平局排序得到的顺序不变、copyLink 插在 openInBrowser 后。

## 2. 影响面

| 文件 / 函数 | 改动性质 | 触碰安全数据流 | 对应 AC |
| --- | --- | --- | --- |
| `extension.js` `buildIframeHtml()` | **无改动**（按钮不进面板 HTML） | 否 | AC-4、AC-6 |
| `extension.js` `copyDshLinkToClipboard()` | 新增：唯一复制实现（可注入 deps 便于测试） | token（地址含 `?token=`） | AC-3、AC-5 |
| `extension.js` `copyDshLinkCmd()` | 新增：成功/失败双语通知 | 否 | AC-2、AC-3 |
| `extension.js` `activate()` | 修改：注册 `dshPanel.copyLink` | 否 | AC-5 |
| `package.json` / `package.nls*.json` | 新增命令条目 + `view/title` 菜单项（`navigation@2`，全组显式 `@1..@5`）与双语标题 | 否 | AC-1、AC-5、AC-7 |
| `test/copy-link.test.js` | 新增 | — | 全部 |
| `test/bilingual-ui.test.js` | 修改：[6] 补「面板 HTML 无复制按钮」反向断言（024 移至标题栏） | — | AC-7 |
| `docs/TESTING.md` | 测试地图补行 | — | — |

## 3. 契约变更与兼容

| 契约 | 新形态 | 旧形态 / 回退 | 探测方式 |
| --- | --- | --- | --- |
| `view/title` 菜单 | 新增 `dshPanel.copyLink`（`navigation@2`，紧跟 `openInBrowser@1`；全组显式序号保持原顺序） | 无（纯新增；旧版无此项） | 菜单位置断言（`copy-link` [1]） |
| 命令清单 | `dshPanel.copyLink` + nls 双语键 | 无（纯新增） | nls 键集测试守卫 |
| webview 消息 | **不涉及**（本能力不经过 webview） | — | AC-4 静态断言 |
| DSH 契约 | 不涉及 | — | — |

## 4. 状态与并发

| 状态 | 位置 | 谁置位 | 谁清理 | 失效策略 |
| --- | --- | --- | --- | --- |
| —（无 webview 状态） | — | — | — | 标题栏图标直连命令，无 pending/回执状态 |

并发：命令可被连点重复执行——每次独立 resolve/write，无共享可变状态；VS Code 对
同一命令的并发调用天然串行化（UI 线程），重复复制同一地址幂等，无需去重。

## 5. 安全审查

- [x] 地址不进 `spawn`/`exec`；无新增 HTML 插值（本能力不生成面板 HTML/脚本）。
- [x] webview CSP 不放宽、面板 HTML/脚本零改动（AC-4：地址根本不进 webview）。
- [x] 菜单项只执行本扩展自注册命令，无外部输入面。
- [x] token 不进日志、不进错误消息（`reason` 先脱敏 `token=`）；不落盘。
- [x] 文案双语走 `tr()` / 清单 nls（023 守卫覆盖）。

## 6. 测试策略（先红后绿）

| 层 | 套件 | 要加的断言（映射 AC） |
| --- | --- | --- |
| L2 清单/菜单 | `test/copy-link.test.js` [1][2][6] | AC-1 菜单位置与 `@` 序号；AC-4 无 webview 消息/按钮；AC-5 注册与 nls |
| L1 宿主逻辑 | `test/copy-link.test.js` [3][4][5] | AC-2/AC-3 成功与失败通知、`token=` 脱敏、空地址、clipboard API 缺失 |
| 守卫 | `test/bilingual-ui.test.js` | AC-7 清单键集 + 面板无按钮反向断言；AC-8 既有断言不回归 |

## 7. 回滚

纯新增菜单项与命令：回滚 = 还原 `package.json`/nls/`extension.js`（命令注册与两个函数），
无状态迁移、无数据、无 DSH 契约变化、webview 无残留。
