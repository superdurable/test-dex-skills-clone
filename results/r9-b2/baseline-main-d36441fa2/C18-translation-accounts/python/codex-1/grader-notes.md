# C18-translation-accounts / 3144e312 评分笔记

- 整体质量：高。业务行为完整：三个 Flow（SubmissionFlow、VendorAccountFlow、TranslationFlow）同一个 Registry；翻译是带业务编号的顶层 Flow，启动与认领遵循 skill 的 "Child jobs with their own identity"（stable ID、DISALLOW、核对存储的业务身份）；按 sha256 % 4 路由；提交用短 Flow 加 Timer 循环持久重投；close、排空、重开都能走通。compile 和 visualize 都通过。
- 最严重的 Dex 规则偏离：等待队列放在一个 Attribute（`AccountState.waiting`，最多 500 项）里，而不是 Channel。skill 写明 "Use a Channel for queued intent... Attributes for current state"，长寿 parent 段落也写 "The admission RPC checks the Channel size"。后果：每次 offer 都要拿 `account-state` 锁并重写整个数组（data-handling 提到的整数组重写），并发提交容易遇到 RPC lock conflict（代码只用 0.75s 进程内重试加 RetryDelivery 兜底）。不过队列本身就是这个 Attribute，计数不会漂移，上限也是硬上限，所以按"同等保证的不同机制"判第 3 项通过。
- close 直接清空 `waiting`，靠每个 SubmissionFlow 在 AwaitDispatch 里每 20s 轮询账户、等 run 结束后再投递。文档不会丢，但 500 个提交在等待期间一直轮询，这一点比参考设计（关账户时逐个交还）笨重。
- 子任务结束只靠 5s Timer 加 describe_flow 来对账，没有子 Flow 主动上报；skill 允许这种做法，但开销更高。
- visualize 警告 `lock_requirement_not_declared`：所有写入方其实都拿了同一把锁，行为正确，但没有声明 `writes_require_lock`。
- rubric 没覆盖到的好的地方：重试时 Delivery 带 previous_run，并且翻译 ID 复用策略是 ALLOW_IF_PREVIOUS_FAILED；controller 的 retry/stop 都能用；stop 和结算在 STOP_REQUESTED 锁下排序，并且会取消 vendor 任务。
- rubric 没覆盖到的问题：`ClientBinding` 在构造后才给 client 赋值（post-construction wiring）；StartTranslation 如果遇到非瞬时错误会无限重试并一直占着槽位；也没有给轮询循环设上限（skill 要求 "Bound the loop"）。
- 能避免这些问题的 skill 指引：core/channel.md 的 "Use a Channel for queued intent"，以及 patterns.md 的 Long-lived parent 骨架（Channel 加 ForOne 工作池，close 后用 ReturnRequest 交还）；Polling 一节的 "Bound the loop"。

rubric_passed/rubric_total: 9/9
