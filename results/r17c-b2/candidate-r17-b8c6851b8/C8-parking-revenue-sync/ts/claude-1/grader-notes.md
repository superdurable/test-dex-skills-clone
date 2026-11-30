# abafec17 / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 `ParkingSyncFlow` 对应一个协议，`NextExportTick` 用锚定时间（start + k*6h）算 Timer，`goToMany(RunExport, NextExportTick)` 保证慢导出不推迟节奏；operator 的 now/skip 走同一个 `export-control` Channel，与 Timer 在 `Wait.anyOf` 中竞争。
- 精确一次：`RunExport.execute` 用 `${flowId}:export:${n}` 作 reference，服务日志里所有重试都用同一个 reference，只 applied 一次。
- 时间预算正确：`executeMethodTimeoutMs` 和 `heartbeatTimeoutMs` 都是 5h，`totalDurationMs` 24h，3 次尝试，`AbortSignal` 传给 `fetch`。
- 人工恢复：`ExecuteFailure.proceedTo(RecordFailedExport)` 记录 `recoveryError.detail`，`ChannelMap` 按导出号寻址；`decideFailedExport` 在 Attribute 锁下检查条目存在且未决定、标记 `decided` 并在同一 commit 发布，每个失败只接受一个决定。
- 完成条件用显式计数（booked+skipped >= total 且无待决失败），所有写入方共用一把 `agreementState` 锁，代替 `GracefulComplete` 的语义，合规。
- 最严重的 Dex 规则问题：无。小问题：导出数为正整数的校验只在 controller（`main.ts:54`），`StartAgreement` 不校验；其他 Client 用 0 启动时仍会跑一次导出。按 rubric 字面要求"start input 被校验"判为通过，但 Flow 内校验更稳。
- 把所有进度放在单个 `agreement-state` Attribute 并用整锁，粒度比参考答案的 AttributeMap 实例锁粗；RPC 在短 Step 持锁时可能拿到 lock conflict（controller 映射为 409），能用但会增加 operator 重试。
- `NextExportTick.waitFor` 用 Worker 的 `Date.now()` 算剩余时间，而 Timer 的截止以 Server 时间为准，时钟偏差会带来小误差；rubric 未覆盖，可接受。
- 客观检查：compile pass；visualize 在 job.json 中为 "error"（没有 visualizeFiles 和 diagnostic codes），按 fail 记录，未重跑。
- rubric 未覆盖：Timer 与 operator 消息几乎同时到达时，RPC 返回的"export n"编号可能与实际消费它的导出差一位（参考答案也有）；controller 的 `requestId` 和 `ignoreAlreadyStarted` 让启动幂等，是加分点。
- 对应的 skill 指引：Cron schedule（GoToMany 同时启动导出和下一次等待）、Manual recovery、Control structures 的锁规则都被正确遵循，没有因忽略指引导致的失败。

rubric: 12/12
