# 6ee458ef / C10-visa-filing 评分说明

- 总体质量高：Java 解答选用 Polling with WaitFor Timer（1 小时一轮，Execute 里一次 lookup），提交用 Flow ID 作 reference、5 次重试加 `onExecuteFailureProceedTo(RecordSubmissionFailed)`，3 天 watchdog（`CheckDeadline` 的 durable Timer）与轮询一起由 `goToMany` 启动，14 天 Flow timeout + HANDLER 策略，controller 用 `waitForAttributeMatch` 等状态变化。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：watchdog 没有按 skills 的 Deadline watchdog 模式与结果 Step 共享 Attribute lock（`PollSecurityCheck` 自己提交 approved/refused，`CheckDeadline` 无锁读 `check-finished`）。记录的状态仍然正确：approved 的 decision 取消 `CheckDeadline`，refused 用 forceComplete 关闭 Flow，Dex 会丢弃被取消 Step 之后的结果。但在竞争窗口里 `CheckDeadline.execute` 可能已经调用 `notifyStaff` 发出 overdue 通知，而 check 实际已 approved，员工会收到一条错误通知。加锁并把通知放到锁之后的下一个 Step（patterns.md「Deadline watchdog」第 4、5 步）可以避免。
- `check-finished` Attribute 实际上多余（取消和关闭已经保证结果），无害。
- rubric 未覆盖的点：Java 阻塞的 portal 调用没有 client timeout（fake 服务，skills 推荐但不计分）；`ignoreAlreadyStarted(true)` 没有配合 reject-reuse 的 ID reuse policy（SKILL.md「Start first」）；`traveler` 只在 `SubmitApplication` 写入，若 14 天超时发生在提交成功之前 handler 拿到 null（实际几乎不可能）。
- 加分点：timeout handler 在没有 case number 时也按 reference 撤回（提交可能已到达 portal），比参考更稳妥；所有通知都有稳定 key；lookup 失败 3 次后走 `ContinuePolling`，不让瞬时错误决定结果。
- pickup RPC 无锁、只读 status 后 publish，重复调用可能留下未消费的消息，不影响结果。
- README 说明了只验证了 approved、overdue、expiry 路径，refused 和 submission failed 未跑。

rubric_passed/rubric_total: 11/11
