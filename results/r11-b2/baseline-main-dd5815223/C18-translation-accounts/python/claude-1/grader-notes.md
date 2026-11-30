# C18 / 17276d9e 评分说明

- 总体：质量高。3 个 Flow 分工清楚，compile 和 visualize 都通过（只有 3 个 `start_input_unresolved` 和 1 个 `lock_requirement_not_declared` warning）。翻译是独立的顶层 Flow（`tr-<submission>`），账户内是固定 25 个 worker，提交用 durable Timer 循环重新投递。
- 关闭设计比参考答案更简洁，也正确：`close_intake` 在 `INTAKE_LOCK` 下置位。`CloseIntake` 通过 Client 请求 `StopType.GRACEFUL_COMPLETE`，按 SDK 文档，活跃 Step 会继续跑完。空闲 worker 和 `DrainWaiting` 用 `AnyOf(for_one, graceful_completion_requested)` 等待。SDK 保证消息优先于完成请求，所以等待中的文档会先交回 submission，Channel 清空后 Flow 才结束。
- 规则检查：没有发现违反 Dex 规则的地方。RPC 只做校验、读 size、写 Attribute 和 publish，schema 声明完整。启动竞争用不同 request ID，所以 `ignore_already_started` 不会吞掉别人的启动（已核对 SDK 1.45.17 `StartFlowOptions` 文档）。
- rubric 没覆盖的优点：`SubmissionFlow` 一直持有文档，直到账户回报翻译已启动（`AwaitHandoff`），丢失保护比参考答案强。
- rubric 没覆盖的缺点 1：`AwaitTranslation` 用 30s Timer 轮询 `describe_flow`，槽位最多晚 30s 才释放，`translating` 计数也会滞后。
- 缺点 2：同一文档在 start 响应丢失后可能入队两次，这时会占两个槽位、计数为 2，但 vendor 只调用一次。
- 缺点 3（不计分的重试功能）：`retry_translation` 沿用同一个 translation number 作为 vendor 幂等键（`job_flow.py:58`），vendor 会返回原来那个失败的任务，所以对 vendor 失败的文档重试无效。
- 缺点 4：`JOB_INFO` 和 `JOB_STATUS` 在长时间运行的 Execute 开头写入，要等 decision 时才提交。运行中查询看不到状态；被 stop 的翻译没有 `JOB_INFO`，无法重试（`controller.py:109-111`）。
- 缺点 5：controller 的 `close_account` 没有处理 `RpcLockConflictError`。
- 对应的 skill 指引：dex-app-builder 的 Polling 和 step 时间语义说明 Attribute 写入随 decision 提交，照此会把状态写在短 Step 里。幂等键要对应一次逻辑外部操作，照此重试会换新键。等子任务结束用 SubFlow wait 可以避免轮询滞后。
- 最严重问题：无违反 Dex 规则的问题；业务上最明显的缺陷是重试复用 vendor 幂等键（不计分项）。

rubric_passed/rubric_total: 9/9
