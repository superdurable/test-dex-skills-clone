# f2b8c934 / C8-parking-revenue-sync 评分笔记

- 总体：业务行为基本正确。锚定 6h 节奏，用 `goToMany` 并行导出，引用是 `flowId:export:n`，重试 3 次并显式设了 24h 总时长、3h method/heartbeat timeout，还传了 `AbortSignal`。失败导出用按编号分键的 ChannelMap 等待决定，用 `gracefulComplete` 收尾。services-log 里没有重复记账，也没有一个 key 用多个 reference 的情况。
- 最严重的 Dex 规则问题：`dexcli visualize` 报 5 个 error，objective 记为 fail。`settle()` helper 把 `gracefulComplete/deadEnd` 藏在函数里（`hidden_dex_decision`，flow.ts:126/166/176）；RPC 的 `nextSteps` 是动态拼出来的数组（`dynamic_step_target`，flow.ts:210/225）；`CheckCompletion` 也因此被判为不可达。这违反 SKILL.md "fix every `dexcli visualize` error diagnostic before handoff"，以及 fdg-authoring.md 里 "Return Dex decisions directly from Step methods" 这一条。
- run-now/skip-next 没有用 Channel 加 `AnyOf`，而是由 RPC 直接 `cancelingSteps: [AwaitNextExport]` 并启动新 Step。这些 RPC 和 `AwaitNextExport.execute` 共用 `stateLock`，取消对象在 commit 时才选定，所以没有竞态，按替代机制判 pass。代价是图里看不到这条控制路径，FDG 也不完整。
- 导出次数的正整数校验只在 controller 里做（main.ts:56），`StartAgreement` 不校验。从别的 Client 或 Dex Web 启动时，输入 0 仍会跑一次导出。rubric 没有规定校验放在哪里，所以判 pass。skills 的 Cron 模式要求在起始 Step 里校验、不合法就 `forceFail`。
- 全部状态放在一个 Attribute `agreement-state` 里，用一把锁串行所有写入者（RPC、调度 Step、记账 Step、恢复 Step）。语义正确，但竞争集中。controller 用有界重试处理 `RpcLockConflictError`，这样可以接受。`bookings` map 随导出次数增长（360 条可以接受），rubric 没有覆盖这一点。
- 锁设计好的一面：`ExportTakings` 这个长 Step 不持锁，计数放在短 Step `RecordBooked` 里做，避免了导出期间长时间占锁。
- 小问题：`jsonCodec` 的 decode 直接做类型断言，不做结构校验；WaitFor 用 `Date.now()` 计算剩余时长，对锚定调度来说可以接受。
- 如果遵循了 skills 的哪条指引能避免问题：按 fdg-authoring.md 让每个 Execute 直接 return decision，把 RPC 的 `nextSteps` 写成 `StepMovement.of` 数组字面量，或者按 Cron 模式改成 Channel 加 `AnyOf`，visualize 就能通过；按 Cron 模式在 `StartAgreement` 里校验次数。

rubric_passed/rubric_total = 12/12
