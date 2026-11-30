# 0c1b60cd / C9-refill-reminders 评分说明

- 整体质量高：一个 prescription 一个 Flow，`ScheduleFirstReminder` 解析时间后进入 `Remind`（`any_of(END.for_one(), Timer)`）和 `SendReminder` 循环；SMS reference 由 Flow ID 加 occurrence 组成，重试稳定。
- 停止逻辑采用 rubric 的设计 (2)：RPC 和 `Remind.execute` 共用 `END_REASON.lock()`，发送决定在锁内提交，SMS 调用在无锁的 `SendReminder` 里，RPC 不会因发送重试而遇到锁冲突；`SendReminder` 还会再查一次 `END_REASON`。
- `Remind.execute` 不显式检查 Timer，而是检查在锁内与 Channel 发布原子写入的 `END_REASON`，语义等价，判为通过。
- 不可读时间走"Execute 先解析再分支"的可接受替代路径：`parse_first_reminder` 捕获所有异常返回 None，设 `UNREADABLE` 并用 0 秒 Timer 立即提醒，之后每 3 天。
- 未发现严重的 Dex 规则违反。小问题：`flow.py:87` 用 `datetime.now()` 计算首次延迟，skills 只禁止用墙钟生成 identity，这里只算延迟，可接受；参考答案用的是 Context 的首次尝试时间。
- rubric 没覆盖的优点：`StartFlowOptions` 用稳定 `request_id` 加 `ignore_already_started` 让重复启动幂等；RPC 只记录第一个结束原因，之后不再覆盖；发送失败有上限（1 小时）并通过 `on_execute_failure_proceed_to` 记录 `SEND_FAILURES` 后继续，不会卡住。
- rubric 没覆盖的缺点：网关"发送后超时"连续失败时，短信可能已送达却被计为 failure 而不是 sent，`reminders-sent` 可能偏低；controller 用异常类名字符串匹配 `RpcLockConflictError`，而 SDK 已导出这个类型。
- 没有失败项，不需要指出相应的 skill 指引。
9/9
