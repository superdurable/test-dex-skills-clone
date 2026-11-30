# C13 ffce25d4 评分笔记

- 总体质量高：静态并行（`go_to_many` 两个 Admit Step 加一个 `FinishDigitization` 汇合 Step），每箱一次 Step 执行，`WaitFor` 用 1 分钟 `Timer`，stop RPC 写 `stop-requested` 并通过 Channel 唤醒冷却中的分支；`.local/restart-history.json` 显示 Worker 重启后从已提交的箱号继续，objective 全部通过。
- 停止边界比 rubric 要求更强：`AdmitOcrBox`/`AdmitColorBox` 的 `execute_lock_attributes` 与 stop RPC 共用 `stop-requested` 锁，箱 Step 开始前就已决定是否 admit。
- 最严重的 Dex 规则问题：外部服务调用（`recognize_text`/`correct_color`，digitization.py:84-91）没有传入由 Flow ID、kind、箱号组成的幂等引用。箱 Step 调用成功但结果未提交时会重试，真实服务无法去重；README 只承认“真实集成需要 idempotency key”，代码没有实现（rubric 7 失败）。
- 遵循 `dex-app-builder/references/core/self-check.md` 的“Every external effect has an idempotency key that is stable across attempts”以及 SKILL.md 中“use the Flow ID ... from the Context”即可避免。
- rubric 未覆盖的优点：controller 用 `request_id` + `ignore_already_started` 让重复 start 幂等，并拒绝同一 collection 不同箱数；`box_count=0` 的空集合也能正确结束；`StepDurability.SYNC`。
- rubric 未覆盖的小问题：`AdmittedBox.ready_at` 用墙钟时间存进 Step input 来模拟耗时，只是 stub 手段，不影响正确性；两个 Admit Step 和 RPC 争同一把锁，controller 只对 `RpcLockConflictError` 重试 5 次，高并发下可能报错但不丢状态。
- `Progress.phase` 用一个枚举同时表达完成数和是否提前停止，可读，但 `stopped_early` 需要 controller 推导，不是独立 Attribute（不影响评分）。
- 时间预算：heartbeat 21 分钟、method 22 分钟，只比最长 20 分钟多 1-2 分钟，余量偏小；重试总时长 2 天较长但有界。调用是 async，可观察取消，无需另加 client timeout。

10/11
