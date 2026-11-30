# C7-adoption-withdrawal / b32b1fb8 评分说明

- 总体质量高：Java 编译和 `dexcli visualize` 均通过（仅 4 个 `start_input_unresolved` warning）。采用 rubric 认可的替代设计：`HomeVisitFlow` 是独立顶层 Flow（ID `VISIT-<n>`），申请 Flow 在 `StartVisit.execute` 里用 Client 带 21 天 timeout 启动它，结果经 `recordVisitOutcome` RPC 发到 `visit-reports` Channel。
- 撤回优先采用定义 (a)：两个 RPC 和 `AwaitVisit` 的 Execute 共用 `application-status` 锁，RPC 在同一 commit 里写结果并 publish，结果写定后拒绝；Channel 声明顺序同时满足 (b)。README 写明了这一定义。
- 没有严重的 Dex 规则违规。较小的问题：
  - `application-status` 在访视阶段从不写入，靠控制器 `effective()` 把未设置映射为 `HOME_VISIT_IN_PROGRESS`；用 Dex Web 或 dexcli 直接看会看到空值。按业务要求（控制器任何时候都能读到状态）判 item 9 通过。
  - `recordVisitOutcome` 在 `StartVisit` 提交 `visit-run-id` 之前到达时会被直接丢弃，要等 12 小时的 reconcile Timer 才能补回；结果不会丢，但最坏会延迟 12 小时。
  - `StopVisit` 没有捕获 `FlowNotFoundException`（参考答案捕获了）；mutation 通常返回 `FlowNotActiveOrNotFoundException`，影响很小。
  - 访视团队 retry 后产生新的 run，申请会因 run ID 不同判为 `UNAVAILABLE` 而拒绝，这和“访视团队可以重试”的业务预期不一致，README 写明了这个假设。
- Rubric 没覆盖的地方：好的方面有 start 和 RPC 幂等（requestId、ignoreAlreadyStarted）、访视编号冲突检测、partner 直接启动和 retry 都带 21 天上限、`handleTimeout` 记录 `TIMED_OUT`；不好的方面是自建的 reconcile 轮询加 run ID 校验增加了不少复杂度，而 SubFlow 设计不需要这些。
- 相关 skill 指导：skills 里 cancel-with-child-flows 模式（SubFlow Condition 加 `StopFlow`）可以省掉 reconcile Timer 和丢消息的窗口；在 start options 里设初始 Attribute 可以让 visiting 状态直接可见。

rubric: 14/14
