# 25437b6c / C9-refill-reminders 评分笔记

- 整体质量：结构清晰，一个 Flow 对应一个处方，`AwaitAndSendReminder` 用 `AnyOf(Timer, stop-signal)` 自循环；发送引用 `[flowId, count]` 稳定，计数和结束原因都可通过 Client 读取；不可读时间走"早一步 Execute 解析"的可接受方案，立即发送并设 `unreadable` 标志。compile 与 visualize 均通过。
- 最严重的 Dex 规则违规：`AwaitAndSendReminder` 的 Execute 声明 `executeLockAttributes: [endReason.lock()]`（refill-reminders.ts:96），并在其中调用 SMS gateway（:121）；而 `endReminders` RPC 也持有同一把锁（:155）。发送和它的重试（fake gateway 第一次必定抛错，故必然重试）期间，refill/STOP RPC 会立即收到 `RpcLockConflictError`；controller 用 10 秒自旋重试掩盖了这一点（controller.ts:81）。这正是 rubric 第 2 项点名的失败情形。
- 其他观察（未计分）：
  - WaitFor 用 `Date.now()`（Worker 时钟）计算 Timer 时长，参考答案用 Dex 提供的 `firstAttemptAt`；rubric 容忍延迟，故第 1 项通过，但时钟偏差会直接影响首次提醒时间。
  - 结束后返回 `deadEnd()` 而非 `gracefulComplete`，Flow 永远保持打开（README 解释为防止保留期后被重新启动），会让每个结束的处方长期占用一个运行中的 Flow。
  - 用一个带 reason 输入的 RPC 和一个无 payload Channel、原因写在 Attribute 里，等价于两个 RPC/Channel，按机制等价处理。
  - 3 天间隔从 gateway 接受时间起算，而非上一个 Timer 到期时间，属合理业务选择。
- rubric 未覆盖：README 写明了"共享锁"设计及其竞态窗口，作者意识到了权衡但选错了方向；controller 的锁冲突重试有界（10 秒），算是部分缓解但若 SMS 重试超过 10 秒仍会把错误抛给药剂师。
- 避免失败的 skill 指引：`dex-app-builder/references/core/attribute.md:48`（Execute 与 RPC 共享锁时不要在该 Execute 调用外部系统；在锁内决定并提交，再在下一个无锁 Step 发送），以及 `core/patterns.md:764` 同一规则。按此拆成"锁内判定 + 无锁发送 Step"，或去掉 Execute 锁改为显式检查 Timer（参考答案方案 1），即可通过第 2 项。

rubric_passed/rubric_total = 8/9
