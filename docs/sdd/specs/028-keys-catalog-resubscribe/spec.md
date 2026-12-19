# 规格 028：快捷键目录变更时不再重入订阅（修切插件激活状态后窗口无响应）

| 项 | 内容 |
| --- | --- |
| 编号 | 028 |
| 状态 | implemented |
| 负责人 | @Vithrive |
| 关联 | [spec 008（快捷键转发）](../008-key-forwarding/spec.md) · [spec 016（侧栏抖动诊断）](../016-sidebar-flicker-diagnostics/spec.md) |
| 创建 / 更新 | 2026-12-17 / 2026-12-17 |

## 1. 背景与问题

用户报告：在 DSH 的**插件页切换插件激活状态**、或在**设置页保存设置**后，VS Code 窗口「无法响应」，
并弹出「窗口未响应 — 可以重新打开或关闭窗口，或者保持等待」。实测（2026-12-16）：

- 卡死时 VS Code 日志：`CodeWindow: detected unresponsive`，渲染采样只有 9~10 个单帧（阻塞在 native）；
- 卡死期间扩展调试日志**零活动**、DSH 服务健康（4–12 ms）、Firefox 里的同一 DSH 页面正常重绘；
- 用户逐项二分后确认：**只与 `dshPanel.forwardVSCodeKeys` 有关**，且行为很反常：
  - 开启时切插件 → 几乎必卡；
  - **从开启切到关闭后**（不重启）再切插件 → **仍然卡**；
  - **重启 VS Code 后**（保持关闭）→ 不卡；
  - 再次开启 → 又卡。
- 与磁盘空间、dsh 版本、机器无关（用户另一台机器空间充裕、旧版 dsh 同样复现）。

根因在两处：

1. **客户端（`dsh-vscode-keys/lib/client.js`）**：`onCatalogChange` 直接调用 `refreshDshIndex()`，而
   `refreshDshIndex()` 在**通知回调内部**先 `clearIndexSubs()` 退订、再 `subscribe()` 重订，并
   `publishStatus()`。DSH 的 `ShortcutRegistry.refreshLabels()` 同步 `state.set(...)`，紧接着
   `refreshFixedLabels()` 又 `fixedCatalog.set(...)`。切插件会让 DSH 重新注册/注销一批命令 →
   目录连续通知 → 插件在通知过程中退订/重订 → 重入风暴（全表 `dshOwner` 扫描 + 宿主消息）。
2. **宿主（`extension.js` 注入壳层）**：`dsh-keys-config` 只在 `enabled` 为真时才回 `keys-ack`，
   **关闭时不给页面任何消息**。已加载的页面因此 `acked` 恒为真、旧表与目录订阅都还在——
   「关了仍卡、重启才不卡、再开又卡」三段现象由此而来。

## 2. 目标

- 关闭快捷键转发后，已打开的面板**立即停用**页面内 keys 插件：不再拦截按键、不再持有目录订阅、
  不再上报状态（不需要重载 iframe、不丢对话/草稿）。
- 目录变更通知只重建索引与回报状态，**订阅只在握手/重新启用时安装一次**；通知回调里绝不退订/重订。
- 重新开启后恢复握手、订阅与转发（无需重启）。
- 旧宿主（`keys-ack` 不带 `enabled` 字段）按开启处理；新宿主带的 `enabled` 字段旧客户端会忽略。
- 其余语义不变：DSH 优先让位、只上报物理键事实、F6 焦点交还、hello 重试上限。

## 3. 非目标

- 不改转发表内容与默认键位，不改 `focusReleaseKey`/焦点交还逻辑（已被用户实测排除）。
- 不改其它配套插件（file-links / layout / open-external / clipboard / workspace）。
- 不修 DSH 自身的快捷键目录实现；不处理 `externalLinkAction=systemBrowser` 等其它触发面。
- 不把「切插件」变成重启 dsh web；不引入新的配置项。

## 4. 用户故事

- 作为 **VS Code 用户**，我关掉快捷键转发后，在 DSH 面板里切插件不应再让窗口无响应。
- 作为 **维护者**，我希望页面内插件对目录通知的处理是幂等的，不随通知次数累积订阅或重入。

## 5. 验收标准（必须可执行）

- **AC-1（通知不重订）**：Given 已握手且装配了 shortcuts 服务，When 连续触发 N 次目录变更（catalog 与
  fixedCatalog），Then `catalog.subscribe` / `fixedCatalog.subscribe` 的调用次数**不随 N 增长**
  （各为 1），且退订次数为 0；让位判定与状态回报仍跟随最新目录。
- **AC-2（显式停用）**：Given 已握手，When 收到 `keys-ack` 且 `enabled===false`，Then `acked=false`、
  按键不再被拦截、目录订阅全部释放；之后再发生目录变更不产生状态消息。
- **AC-3（重新启用）**：Given 处于停用态，When 再次收到 `enabled!==false` 的 `keys-ack`，Then 重新
  安装订阅一次并恢复转发（无需重载）。
- **AC-4（旧宿主兼容）**：Given `keys-ack` 不带 `enabled` 字段，Then 按开启处理（与改造前一致）。
- **AC-5（宿主下发停用）**：Given 面板已加载且转发关闭（含从开启切到关闭），When 宿主推
  `dsh-keys-config{enabled:false}`，Then 壳层必须向页面发一条 `keys-ack{enabled:false}`；
  停用后页面再发 `hello` 不得再被回 `keys-ack`（不重新激活）。
- **AC-6（卸载清理）**：Given 插件 dispose，Then 监听器与目录订阅全部移除，定时器清理。

## 6. 兼容矩阵

| 场景 | 新版宿主 | 旧版宿主 | 说明 |
| --- | --- | --- | --- |
| 新版客户端 + 关闭设置 | 收 `enabled:false` → 停用、退订 | 收不到消息（旧宿主不推）→ 与旧行为一致 | 旧宿主不回归 |
| 旧版客户端 + 新版宿主 | 忽略 `enabled`，按旧逻辑 | — | 旧客户端不会因新字段报错 |
| 新客户端 + 无 `enabled` 的 ack | 视为开启 | — | 兼容 |
| 从未握手（关闭状态启动） | hello 无回执，插件惰性 | — | 与之前一致 |

## 7. 风险与回退

- 风险：停用后若用户立刻重新开启，需要宿主再次下发 `keys-ack`——`pushForwardKeysConfig()` 已覆盖
  `onDidChangeConfiguration` 的开启路径。
- 回退：两处改动均可独立还原（客户端订阅生命周期 / 壳层停用消息）；行为退回「关闭后仍需重载」。

## 8. 验证记录

- 2026-12-17：`npm test`（TMPDIR 可写）全绿：31 套 / 1743 项断言；`test/key-bridge-client.test.js`
  覆盖 AC-1..AC-4、AC-6（76 项），`test/key-bridge.test.js` 覆盖 AC-5（105 项）。
  本沙箱的 `TMPDIR` 指向只读的 VS Code `data/tmp` 时，13 个需要临时目录的套件会 EROFS——
  用 `TMPDIR=/tmp npm test` 即全绿（与本次改动无关）。
