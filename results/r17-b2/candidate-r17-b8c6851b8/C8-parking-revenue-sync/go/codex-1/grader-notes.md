# 924f4a81 / C8-parking-revenue-sync 评分笔记

- 整体质量高：编译和 `dexcli visualize` 均通过；一个 Flow 承载一份协议，`ScheduleExport` 用锚定的持久 Timer（`NextDue` 递推 6h）并以 `GoToMany` 同时启动导出和下一次等待，慢导出不影响节奏。
- 账本调用在 `BookTakings.Execute`，reference 为 `parking:<flowId>:<n>`；3 次重试、`TotalDuration` 覆盖三次 2h 尝试、method/heartbeat timeout 均为 2h1m，`ctx` 传入 HTTP 调用；服务日志显示 export 2 被拒 6 次后由运营重试成功，始终同一 reference，无重复入账。
- 与参考设计不同：没有 Channel 和运营等待 Step。run-now/skip-next 是加锁 RPC，在同一提交里占用槽位、启动导出或计数跳过、启动新的 `ScheduleExport` 并 `CancelSteps` 旧等待；失败记录在一个加锁 Attribute 的 `Failures` map 里，retry/skip RPC 在同一提交里检查并认领该 export。按 skills `core/rpc.md`（取消集合在提交时决定、共享同一锁可串行化）判断，这是正确且无竞态的替代机制，因此第 3、7、8 项判通过。
- 完成条件用显式的 `Booked+Skipped==Total` 计数，在最后一个未决导出被入账或跳过时 `GracefulComplete`；无活动 Step 时 Flow 保持打开（skills `core/step.md` DeadEnd 行）。
- 最严重的 Dex 规则问题：无硬性违规。次要点：偏离 skills 推荐的 Cron schedule（Channel + `AnyOf`）和 Manual recovery 模式，正确性依赖 RPC 锁与提交时取消的细节语义，可读性和可视化（FDG 看不到运营决策路径）较差；所有状态集中在一个 JSON Attribute 并由所有写者共享一把锁，规模大时争用较多。
- rubric 未覆盖的优点：`ReadTakings` 与 `BookTakings` 分开，金额持久携带，运营重试时不重读计量；Worker 停机后按存储的截止时间补跑；README 说明了 RPC 与 Timer 的先后语义。
- rubric 未覆盖的风险：run-now 的新节奏取 Worker 本地时钟（`time.Now()`），与服务端时钟可能有偏差；影响很小。
- Go 调用可观察取消（`ctx`），无需额外客户端超时说明。
- 若遵循 skills `polling-and-timers.md#cron-schedule` 与 `failure-handling.md` 的骨架，设计会更贴近标准模式并在 Dex Web 中显示运营等待节点，但本次评分不因此扣分。

rubric_passed/rubric_total: 12/12
