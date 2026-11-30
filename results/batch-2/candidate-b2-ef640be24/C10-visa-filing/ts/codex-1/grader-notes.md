# 3596d5ac grader notes (TypeScript)

- 整体质量中上，代码非常紧凑：结构与 721c42da 相同。一个轮询方法调用用 3 天的 Step options 加 `ExecuteFailure` → `CheckOverdue` 来保证期限；每次变化先通过 Flow 自己的 RPC 提交 `check`，再写 Stream；checkpoint 用 `getLastHeartbeatValue`；14 天 Flow timeout 正确。
- `timeoutPolicy` 没有显式写成 HANDLER。它能生效，是因为 TS SDK 在 Flow 实现了 `handleTimeout` 时把 DEFAULT 解析为 HANDLER。代码不够明确，但行为正确。
- 最主要的 Dex 规则风险：在 Execute 中经 Client 调用本 Flow 的 RPC，依赖可变的 `ClientHolder`。`recordCheckStatus` 和 `choosePickupSlot` 两个 RPC 都不持锁，pickup RPC 被重复调用时会多次 publish。README 也承认：重试耗尽（包括基础设施故障）会被记成 overdue。
- rubric 没覆盖的问题：一行写多条语句，可读性差；Attribute 名 `status`、`check` 偏泛；Flow ID 用了哈希，不便排查。没有缩短任何业务时长。
- 失败项：无。

rubric_passed/rubric_total: 11/11
