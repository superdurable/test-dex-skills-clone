# edbf9954 / C9-refill-reminders 评分笔记

- 整体质量：结构清晰，一个 Flow（`PrescriptionReminders`）四个 Step，调用了提供的 SMS gateway，reference 由 `flowId` 和提醒序号派生并在重试间稳定，`timeout_after_apply`（504）按已发送处理，日志无重复 apply。不可读时间走"先在 Execute 解析再立即发送"的可接受替代方案，并有 `schedule: "unreadable"` 标记。
- 最严重的 Dex 规则违反：`SendReminder` 声明 `reminderState.lock()`，在持锁期间调用 `sms.send`（`src/reminder-flow.ts:121,139`），而 `endReminders` RPC 也取同一把锁（`src/reminder-flow.ts:189`）。发送期间 refill/STOP RPC 会以 `RpcLockConflictError` 失败，controller 只能轮询重试 12 秒（`src/controller.ts:65-77`）。README 把它当作有意设计（"stop action shares a Dex lock"），rubric 第 2 条明确判 fail。
- objective：compile pass；harness 的 visualize 结果为 error（无诊断码），记为 fail。代理自己生成的 `.dex/PrescriptionReminders.json` 里已报出 `locked_method_external_call`，说明工具已经提示，代理没有据此改设计。
- rubric 未覆盖的优点：`executeRetry` 只 1 次 + `executeFailure` proceed 到无锁的 `AwaitSendRetry` 退避，缩小了锁持有时间；`deliveryPending` 向药剂师暴露"最后一条可能已发出"的不确定状态。
- rubric 未覆盖的问题：`AwaitReminder.waitFor` 用 Worker 时钟 `Date.now()` 计算 Timer 延迟（reference 用 `context.firstAttemptAt`），目标是持久化的绝对时间，影响有限；DST 重叠时间被当作不可读（reference 取较早时刻），提示词未定义，不扣分；用单个 RPC 加 reason 参数代替两个 RPC，业务等价。
- 若遵循 skill 指引可避免的失败：`dex-app-builder/references/core/attribute.md:47` 明确写"当 Execute 声明的锁 RPC 也会取时，在该 Step 持锁决定并提交，再在下一个无锁 Step 做外部调用"，以及同文件第 53-54 行的两种停止语义表格。按该规则把 SMS 调用移到不持锁的 Step（或干脆不加锁，靠 Channel + 显式 Timer 检查）即可通过第 2 条。

8/9
