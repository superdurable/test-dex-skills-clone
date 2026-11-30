# cd5e15a5 / C9-refill-reminders 评分说明

- 总体质量：较高。一个 Flow 对应一个处方；`AwaitAndSendReminder` 用 `AnyOf(Timer, endSignals.forOne())` 循环，Execute 先在 `end-reason` lock 下检查结束原因，再显式检查 `hasTimerFired(0)`，然后才发短信。短信 reference `<flowId>:reminder:<n>` 在重试中不变；无法解析的时间走"前一个 Execute 先解析"的备选设计，属于可接受方案。编译通过。
- 最严重的 Dex 规则问题：短信调用放在了持有 `endReason.lock()` 的 Execute 里，且 retry budget 是 5 次、最长 5 分钟（`src/refill-reminder-flow.ts:104-108,127`）。skill `core/patterns.md`「Close a reply window」要求被锁的 Execute 保持短小，provider 调用放到下一个 Step。现在网关慢或重试期间，refill/STOP 的 RPC 会一直遇到 lock conflict，而 controller 只重试 5 秒（`controller.ts:79-81`），之后就把错误抛给调用方。
- 第二个问题：`reminders-sent` 和 `end-reason` 是 indexed Attribute（l.53-54），但没有写 `// dex:indexed-attribute` directive，所以 `dexcli visualize` 报 2 个 `v2_indexed_attribute` error。照 skill `fdg-authoring.md`「Indexed Attributes」写 directive 就能避免；而且这两个 Attribute 本来也没有列表需要索引（"Index an Attribute only when a list needs it"）。
- 小问题：WaitFor 用 Worker 的 `Date.now()` 计算 Timer delay（l.114），没有用 Dex 提供的 `context.firstAttemptAt`，Worker 时钟偏差会直接让第一次提醒提前或推迟。rubric 能容忍这点，但参考答案的做法更稳。
- rubric 没覆盖到的优点：两个 RPC 和 Execute 共用一把 lock，连"已经决定发送、但还没发出"的那条也能拦住，比 rubric 要求的更强；先到的结束原因会被保留并返回；有 `RecoverFromSendFailure` 兜底，用同一个 reference 在 15 分钟后再试；没有为了测试缩短间隔，测试用的是 `skipTimer`。
- rubric 没覆盖到的风险：上面说的 lock 持有时间和 RPC 被拒绝，rubric 第 2 项只看"能否拦住发送"，不看 RPC 的可用性；visualize 失败也不影响任何一项 rubric。
- 9/9
