# 9f984a15 / C4-budget-revision 评分笔记

- 总体质量高：编译与 `dexcli visualize` 均通过；`startRound` 用 `GoToMany` 并发启动每个部门的 `checkApproval`，结果进 `check-results` Channel，由唯一的 applier 链 `applyNext -> openDraft -> computeRevision -> saveRevision -> applyNext` 逐个处理。
- 互斥机制与参考答案不同：没有 token Channel，而是“单一消费者队列”（接近 skills 中的 Drain a Channel 思路）。只有一个 applier 实例，按构造保证 open..save 之间只有一个调整，没有令牌丢失或重复令牌的风险；按评分规则 2 判为等价的正确设计。
- 每个阶段是独立 Step、`MaximumAttempts: 2`，失败经 `ProceedToOnExecuteFailure(failAdjustment{})` 记录 failed 后继续循环（SDK 文档确认恢复 Step 收到同一类型的 `Work` 输入）；obsolete 在 compute 内记录 withdrawn 并跳过 save。报告既是完成输出也是 `report-text` Attribute。
- 最严重的 Dex 规则问题（item 10）：controller 的 Flow ID 默认是固定的 `budget-round-demo`，不从季度/区域等业务身份派生；Request ID 只由 Flow ID 派生（`"start-"+id`），没有覆盖完整启动请求，又开了 `IgnoreError`、没设拒绝复用的 ID reuse policy。下个季度若沿用默认 ID，会静默附着到旧 run。遵循 dex-app-builder SKILL.md “Start identity / Start first”（Flow ID 来自业务操作，Request ID 来自完整启动请求，用拒绝复用的 policy 配合 ignore already-started）即可避免。
- 次要问题：`computeRevision`、`saveRevision` 对 `Records` 加 `ExecuteLockAttributes`，锁在慢的外部调用期间一直持有（锁会跨重试和退避）。单链设计下没有竞争，这个锁其实多余；以后若有 RPC 共用这把锁就会被阻塞。
- 次要问题：`checkApproval` 的 Check 允许 2 次尝试（题目只要求各个 apply 阶段这样做）；新增的 `rejected` 结果和额外测试 flag 都在 README 中写明为假设，合理。
- rubric 没覆盖到的优点：单链设计让开始/结束时间和 Records 写入天然串行，追加记录按 Index 做了幂等（`appendRecord`）；`Total == 0` 时 `SkipWaitImmediately` 直接出报告，空列表也不会卡住。
- rubric 没覆盖到的风险：单链 applier 的 `applyNext` 没有 ExecuteFailure 路由；它只做 Dex 内部操作，用服务端默认重试，实际风险低。
- 结论：13/14
