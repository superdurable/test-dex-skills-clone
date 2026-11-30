# 96de3270 / C10-visa-filing 评分备注

- 总体：质量高。WaitFor Timer 轮询 + 短的 RecordCheckStatus 提交 Step + 与轮询同时由 goToMany 调度的 3 天 deadline watchdog，结构与 skills 的 Deadline watchdog 模式一致；14 天用 Flow timeout + handler；Execute failure 路由、RPC + Channel、Attribute revision + waitForAttributeMatch 都正确。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题（未致失败）：watchdog 的截止时间 `checkDueAt` 在 SubmitApplication.execute 用 Worker 的 `Date.now()` 计算并放进 input，WatchCheckDeadline.waitFor 再用另一次 `Date.now()` 计算剩余时长（src/visa-flow.ts:76,194）。watchdog 在提交记录后立即开始，直接用 `Timer.byDuration(CHECK_LIMIT_MS)` 就够了，现在的写法依赖各 Worker 的时钟同步。RecordCheckStatus 也用 Worker 时钟和 `checkDueAt` 比较（:167）。
- 次要问题：每个 Step 和 RPC 都用 Worker 时钟的 `deadlineReached()`（:53-55）重复判断 14 天期限，与 Flow timeout 重复，Worker 时钟偏快时可能提前 deadEnd，但最终仍由 timeout handler 记录 expired，不影响结果。
- 服务接口是同步的（src/services.ts:6-12），submit/lookup 不接收 `context.cancellationSignal` 或 `AbortSignal.timeout`。Timer 形态下 rubric 不要求逐次调用的超时，但真实门户调用改成异步时没有现成的取消位置；skills typescript.md:121、patterns.md:103 要求把 signal 传给支持它的调用。
- 过期撤回：没有 case number 时按提交 reference 撤回（:251），这是 prompt 没有说明的门户能力，属于自行假设；rubric 接受只在有 case number 时撤回。
- rubric 未覆盖：overdue 之后继续轮询，迟到的 approved 仍可进入取件（business 解释合理，README 有说明）；RPC 在 Channel 发布前就把 phase 置为 completed，AwaitPickup 只负责结束 Flow，若 14 天 timeout 恰在两者之间触发，handler 看到 completed 直接 deadEnd，行为仍正确。
- 可避免上述问题的 skills 指引：primitives.md:111「不要从 Date.now() 派生」的思路、patterns.md「Deadline watchdog」第 2 步 `Timer(deadline)` 直接按时长写；self-check.md:37「整个 Flow 的 deadline 就是 Flow timeout」。
- 11/11
