# 64137c0c / C9-refill-reminders 评分说明

- 总体质量：较高。一个 `RefillReminderFlow` 对应一张处方，`ParseSchedule` -> `AwaitReminder`（`AnyOf(stop.forOne(), Timer)`）-> `SendReminder` 循环；refill/STOP 两个 RPC 在 `end-reason` 锁下写结束原因并 publish，`AwaitReminder` 的 Execute 持同一把锁检查已持久化的结束原因，再进入不持锁的 `SendReminder` 调用 SMS，正好是 rubric 第 2 项的设计 (2)，符合 skill 的 "Keep external calls out of methods that hold a lock an RPC takes"。
- SMS reference 为 `flowId:runId:reminder-n`，跨重试稳定；services-log 中 timeout_after_apply 后的重试被网关判为 duplicate，没有重复发送。
- 不可读时间走 rubric 认可的替代方案：在前面的 Execute 中解析，失败则置 `schedule-unreadable` 并立即发送，不会失败或卡住。
- 最严重的 Dex 规则问题：无硬性违规。次要问题是 `AwaitReminder.waitFor` 用 Worker 的 `Date.now()` 计算 Timer 延迟（flow.ts:81），而不是 Context 的 first-attempt 时间；Worker 时钟偏差会让首次提醒提前或推迟。参考 SKILL.md "The Context carries ... the first-attempt time of its current call" 可以避免。
- rubric 未覆盖的不足：`SendReminder` 重试 30 分钟后经 `RecordSendFailure` 跳过该提醒并记为 failed，但网关"可能发送后超时"，该提醒可能已送达，`sent-count = n - failed` 会少计；DST 跳过的本地时间被向前平移而不是视为不可读（README 写明了这一假设）；Intl 对时区名大小写不敏感（不计分）。
- rubric 未覆盖的优点：后续提醒对齐首次时间的 3 天网格且不补发积压；controller 对 RPC lock conflict 做了有界退避重试；结束原因"先到者为准"。
- 客观结果：compile pass；job.json 中 visualize 为 "error"（visualizeFiles 为空，原因未知，按要求未重跑），记为 fail。
- 结果：9/9
