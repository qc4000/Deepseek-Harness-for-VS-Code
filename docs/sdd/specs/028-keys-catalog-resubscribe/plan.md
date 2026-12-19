# 方案 028：快捷键目录通知只重建索引，不重入订阅

| 项 | 内容 |
| --- | --- |
| 规格 | [spec.md](spec.md)（状态：implemented） |
| 负责人 | @Vithrive |
| 更新 | 2026-12-17 |

## 1. 方案概述

问题链：切插件 → DSH 重新注册命令 → `ShortcutRegistry.refreshLabels()` 同步 `state.set` +
`fixedCatalog.set` → 通知 keys 插件 → 插件在通知里**退订 + 重订 + 全表扫描上报** → 重入风暴；
且宿主关闭设置时**不发停用消息**，已加载页面永远停在旧状态。

两条改动：

1. 客户端 `dsh-plugins/dsh-vscode-keys/lib/client.js`
   - `installIndexSubs()`：只在握手（或重新启用）时安装一次 catalog/fixedCatalog 订阅；标志
     `dshIndexSubsInstalled` 保证幂等，`clearIndexSubs()` 时清零。
   - `buildDshIndex()`：只读快照重建索引（原 `refreshDshIndex()` 的读取部分），不订阅/不退订。
   - 通知回调 `onCatalogChange = () => { buildDshIndex(); publishStatus() }`——不再调用
     `refreshDshIndex()`。
   - `onHostMessage` 收到 `keys-ack`：`enabled === false` → `standDown()`（`acked=false`、清空表、
     `clearIndexSubs()`、清索引、停 hello）；缺失 `enabled` 视为开启（旧宿主兼容）。
   - `refreshDshIndex()` 保留为 `installIndexSubs() + buildDshIndex()`（调试 API 与握手用）。
2. 宿主 `extension.js` 注入壳层
   - `dsh-keys-config` 处理恒回一条 `keys-ack`，带 `enabled` 字段；停用时 `table={}`、`releaseKey=null`。
   - `hello` 路径行为不变：`!keysEnabled` 时仍不回（不激活）。
   - `hello` 回执加 `enabled:true`，便于客户端识别。

## 2. 影响面

| 文件 / 函数 | 改动性质 | 对应 AC |
| --- | --- | --- |
| `dsh-plugins/dsh-vscode-keys/lib/client.js` `installIndexSubs` / `buildDshIndex` / `onCatalogChange` | 重构 | AC-1 |
| 同文件 `onHostMessage`（`keys-ack` 停用分支）+ `standDown` | 新增 | AC-2、AC-3、AC-4 |
| 同文件 `apply` 的 `disarm` 清理 | 保持并测试 | AC-6 |
| `extension.js` 注入壳层 `dsh-keys-config` 分支（恒回 `keys-ack` 带 `enabled`），`hello` 回执加 `enabled` | 修改 | AC-5 |
| `test/key-bridge-client.test.js` | 扩展断言 | AC-1..AC-4、AC-6 |
| `test/key-bridge.test.js` `[10]` | 更新断言 | AC-5 |

## 3. 契约变更与兼容

| 契约 | 新形态 | 回退 | 说明 |
| --- | --- | --- | --- |
| 宿主壳层 → 页面 `keys-ack` | 新增 `enabled` 字段；关闭时也发（`enabled:false`） | 旧宿主不带该字段 → 客户端视为开启 | 向后兼容 |
| 页面 → 宿主 `hello` / `keys-status` | 不变 | — | 无影响 |

## 4. 并发与幂等

- 订阅安装幂等（标志位）；`clearIndexSubs()` 释放后标志清零，可重新安装。
- 通知回调只读快照，不修改订阅集合 → 不存在「通知中改监听器」的重入。
- 停用/启用/卸载都在同一 JS 线程内同步完成，无竞态窗口。

## 5. 测试策略

- 仿真 `shortcuts` 服务记录 `subscribe`/`unsubscribe` 次数，连发 N 次变更断言不增长（AC-1）。
- 下发 `enabled:false` 断言失活 + 退订 + 无状态消息（AC-2）；再发 `enabled:true` 断言恢复（AC-3）。
- 现有 `ack()` 不带 `enabled`，全部旧断言即兼容性证据（AC-4）。
- 壳层 VM 测试更新 `[10]`（AC-5）。
- dispose 后监听器/订阅归零（AC-6，现有 `[9]` + 新增订阅计数断言）。

## 6. 回退

两处独立可回退；保留旧行为时「关闭后仍需重载窗口」。
