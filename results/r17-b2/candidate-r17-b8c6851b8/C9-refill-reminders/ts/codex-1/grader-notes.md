# 0551615a / C9-refill-reminders 评分说明

- 总体质量高：一个 Flow 对应一次配药，ScheduleReminder 解析时间（Temporal + 给定 IANA 时区），SendReminder 用 `AnyOf(Timer, ended.forOne())` 循环；SMS reference 由 Flow ID 和提醒序号派生；结束原因、计数、unreadable 状态都在 `reminder-progress` Attribute 中，由 Client 读取。
- 客观结果：harness 记录的 visualize 为 `error`，原因是 workspace 没有安装 typescript（`typescript_analyzer_failed`，工具环境问题）。我在 scratchpad 安装 typescript@5.9.3 后用 `--typescript-compiler` 重跑，graph `valid: true`，只有 warning `locked_method_external_call`，因此记为 pass。
- 最严重的 Dex 规则问题：`SendReminder` 的 Execute 持有 `endReminders` RPC 也要的 `reminder-progress` 锁，并在锁内调用 SMS 网关（src/refill-flow.ts:153,178），违反 skill「Keep external calls out of Step methods ... that hold a lock an RPC takes」。缓解措施：单次 attempt（`maximumAttempts: 1`）、10 s method timeout、5 s fetch timeout、失败后转到短的 RetryReminder 并用 Timer 释放锁；controller 对幂等 RPC 用稳定 requestId 重试 12 s，RPC `lockWaitMs` 12 s。所以按 rubric 第 2 条（被拒的调用方会重试）判 pass。
- rubric 没覆盖的优点：区分 504（timeout after apply，计为已发）与未知结果的传输错误，后者用同一 reference 每 30 s 重试，并在 stop 先提交时标记 `deliveryUnconfirmed`；RPC 在锁内先写 endReason 再 publish，Execute 在锁内复查，避免 Timer 赢后误发。服务日志显示一次 timeout_after_apply 和一次被丢弃的重复请求，无重复 apply。
- rubric 没覆盖的不足：WaitFor 用 Worker 时钟 `Date.now()` 计算 Timer 时长（L165），而非 Context 的 first-attempt time，Worker 时钟偏差会让首次提醒偏移；非 200/504 的永久错误会每 30 s 无限重试；没有发送 `tag` 字段（可选）。
- 若遵循 skill 的「Decide and record under the lock, then make the external call in an unlocked Step」，就不需要 controller 侧的锁冲突重试，也不会有 visualize warning。
- 9/9
