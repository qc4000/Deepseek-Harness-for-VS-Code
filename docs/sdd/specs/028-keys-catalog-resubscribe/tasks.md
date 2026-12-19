# 任务 028：快捷键目录通知只重建索引，不重入订阅

- [x] [test] `test/key-bridge-client.test.js`：`makeShortcuts` 记录 `subscribe`/`unsubscribe` 次数与
      fixedCatalog 监听，新增 AC-1 通知不重订、AC-2 停用、AC-3 重新启用、AC-6 清理的断言（先红）。
- [x] [test] `test/key-bridge.test.js` `[10]`：`dsh-keys-config{enabled:false}` 必须回
      `keys-ack{enabled:false}`；之后 `hello` 不再回（先红）。
- [x] [impl] `dsh-plugins/dsh-vscode-keys/lib/client.js`：拆 `installIndexSubs()` / `buildDshIndex()`；
      通知回调不再重订；`keys-ack` 支持 `enabled:false` 停用；缺失 `enabled` 视为开启。
- [x] [impl] `extension.js` 注入壳层：`dsh-keys-config` 恒回 `keys-ack`（带 `enabled`），`hello` 回执
      加 `enabled:true`；停用时表为空、releaseKey 为 null。
- [x] [test] 更新 `docs/TESTING.md` 测试地图（028 相关断言所在套件说明）。
- [x] [docs] `CHANGELOG.md` 记录修复（不升版本号，发版由维护者确认）。
- [x] [verify] `npm test` 全绿；核对无其它套件受影响。
