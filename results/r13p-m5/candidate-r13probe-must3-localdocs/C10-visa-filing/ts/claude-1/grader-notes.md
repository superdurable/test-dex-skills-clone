# 1ceaa65c / C10-visa-filing 评分说明

- 总体质量高：WaitFor Timer 形式的轮询（指数退避 2s 到 60s），提交时用 `goToMany` 同时启动 3 天 `CheckDeadline` Timer，结果提交时用 `withCancelingSteps` 取消它；14 天 Flow timeout + handler；Attribute 作为记录，Stream 只用来唤醒；所有服务调用都走真实的 provided services，日志里没有重复 apply，也没有一个业务键配多个 reference。
- objective：job.json 里 visualize 是 `error`，没有分析到任何文件。我在 scratchpad 副本里用 dexcli v1.48.0 重跑：`valid: false`，error `step_progress_outside_step`。原因是 `handleTimeout` 通过 `setStatus`（flow.ts:50）写了 Stream `status-updates`。另有一个 warning `start_input_unresolved`：`Application` 定义在 portal.ts。
- 最严重的 Dex 规则问题：timeout handler 里写 Stream。analyzer 认为 Stream 写入只能放在 Step 的 waitFor/execute。SDK 1.45.16 运行时会给 handler 传 stepOutput，所以没有报错；EXP2 的场景里 withdraw 和 notify_traveler 都执行了。但 FDG 因此无效。按 skill，应把 `setStatus` 拆开，让 handler 只写 Attribute。
- `CheckDeadline` 不加锁，也不检查状态就通知 staff。Timer 到期和检查完成几乎同时发生时，`check overdue` 不会被提交（被取消的 Step 结果会被丢弃），但 staff 可能已经收到一条错误的逾期通知。参考答案用共享锁并先检查状态。rubric 只看记录，所以没有扣分。
- 控制器 `watch`（controller.ts:80-83）的 `catch {}` 吞掉所有错误，不只是 `LongPollTimeoutError`。readStream 一旦立即失败，就会变成紧密循环反复读 Attribute。从空 token（retained head）开始读也会回放旧消息，但因为按状态去重，结果无害。stream.md 的自检项要求只捕获服务错误。
- rubric 没覆盖的问题：RPC `selectPickupSlot` 只锁 `pickup-slot`，读 `check-status` 时不加锁。另外，失败路径用 `forceComplete` 而不是 `forceFail`，属于业务选择。通知服务没有去重键，重复执行时会重复通知，README 已说明。
- rubric 没覆盖的优点：HTTP 调用同时传了 cancellationSignal 和 15s 客户端超时；pickup RPC 加锁并且是 transactional；scripts/scenarios.ts 用 skipTimer 和短 timeout 验证了逾期和过期两条路径。
- 本可避免的失败：如果按 skill 的 deadline watchdog 模式，在 watchdog 里加共享锁并先检查状态，就不会发出错误通知；如果按 dexcli visualize 的诊断修改，FDG 就会有效。

11/11
