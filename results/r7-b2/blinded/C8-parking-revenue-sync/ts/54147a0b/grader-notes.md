# 54147a0b / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个长跑 `ParkingSyncAgreementFlow` 对应一个 agreement，`goToMany(BookExport, ScheduleNextExport)` 保证慢导出不拖 6 小时节奏；reference = `flowId:export-n`，跨重试和操作员重试稳定。
- 手动恢复完整：3 次 retry、`totalDurationMs` 显式覆盖三次 2 小时尝试加 backoff，`ExecuteFailure.proceedTo(RecordExportFailure)` 记录原因，按 export 号 keyed 的 `ChannelMap` 让每个失败单独决定。
- 决定 RPC 在 controller 端用精确 AttributeMap instance lock + load（`src/controller.ts:90-93`）检查 `status==='failed'` 并在同一 commit 改成 `retry-requested/skip-requested`，避免 retry 与 skip 同时被接受。
- 结束语义正确：最后一次不启动下一个 wait，各分支用 `gracefulComplete`，待决的失败导出会让 Flow 保持打开。
- 与 reference 的差异（均判为等价）：run-now/skip-next 合用一个带 payload 的 Channel；retry/skip 合用一个 ChannelMap 加 payload 而不是 AnyOf 两个 Channel；done 计数从 per-export 记录派生，无共享计数器。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：Timer 与已接受的 operator 命令同时就绪时 Timer 胜出，命令留在 Channel 中，紧接着触发一次立即导出；若恰好是最后一次，已接受的命令被静默丢弃且 `pendingCommands` 不归零。`schedule` Attribute 依赖 Client 在 start 时用 `InitialAttribute` 写入，若别处启动 Flow 而未写入会在 `schedule.get` 处崩溃。重试成功后 `failureCount` 被重置为 0。
- 决定 RPC 的锁要求只写在 doc comment 里，靠调用方传入；若其他调用方忘了传锁，就失去互斥保证（rubric 认可 invocation 级锁，故不扣分）。
- 对应 skill 指引：`core/step.md` 的 AnyOf 非贪婪消费规则、`core/rpc.md` 的 exact AttributeMap instance lock 规则被正确遵循。

rubric_passed/rubric_total: 12/12
