# 2fe208ce C10-visa-filing 评分笔记

- 总体质量较高：一个 `VisaApplicationFlow`，提交用稳定 reference（`context.flow_id`），轮询用 WaitFor Timer 形态，3 天看门狗 `CheckDeadline` 与轮询并行启动，14 天 Flow timeout 用 HANDLER 策略，控制器用 `application-revision` 计数配合 `wait_for_attribute_match` 实现实时更新。compile 和 visualize 均通过；服务日志没有重复生效或多个 reference。
- 最严重的 Dex 规则问题：`PollSecurityCheck` 和 `SubmitApplication` 的 Execute 声明了 `application-state` 锁（`HTTP_STATE_OPTIONS`），而 RPC `select_pickup` 也取这把锁，锁在 portal 调用期间一直持有；RPC 不等锁，会立即 lock conflict（控制器靠重试掩盖）。visualize 已给出 `locked_method_external_call` 警告，agent 没有处理。第 10 项因此不通过。
- 第 1 项用了替代机制：没有用 `RetryPolicy(maximum_attempts=5)` 加 `on_execute_failure_proceed_to`，而是把尝试次数存在 Attribute 里，用 WaitFor Timer 退避并 go_to 自身，第 5 次后记录 `submission failed` 并通知 staff。业务上持久、不重复提交，因此判为通过。但 Step 自身的 `maximum_attempts=3` 没有 ExecuteFailure 路由，Worker 连续崩溃或方法超时会让 run 直接失败，没有业务状态。
- 评分标准没覆盖的点：`check overdue` 之后仍继续轮询，后来批准会覆盖为 `awaiting pickup`（README 说明了，属于业务解释）；看门狗到期时会先查一次状态，查到结果就记录结果而不是 overdue，这是合理的。
- 小问题：`cutoff_reached` 在 Execute 和 RPC 里用 Worker 时钟做守卫，与 Flow timeout 重复；`CheckDeadline.wait_for` 用 `now()` 计算剩余时间（截止时间本身在提交时已持久化，可接受）。staff 和 traveler 通知在重试时可能重复（服务没有去重 key，参考答案也接受）。
- 状态查询是 async httpx，带 8s 客户端 timeout，可以响应取消，满足第 2 项的时间界限要求。
- 能避免失败的 skill 指引：SKILL.md「Repeated execution, snapshots, and locks」写明 RPC 不等锁、Step 在外部调用期间一直持有锁；`control-structures.md` 建议外部调用放在不加锁的 Step 里，只让提交状态变更的短 Step 加锁（参考答案用 `RecordCheckStatus` 就是这样做的）。按 visualize 警告的提示，把调用移到下一个不加锁的 Step 即可。
- 提交失败路由若按 `references/python/primitives.md` 的 `RetryPolicy(maximum_attempts=5)` 加 `on_execute_failure_proceed_to(...)` 写，就能同时覆盖崩溃和超时。

rubric_passed/rubric_total: 10/11
