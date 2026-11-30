# cd3c617e (TypeScript) grader notes

- 整体质量很高：PlanFirstReminder 在 Execute 里解析时间（rubric 接受的替代设计），用 `flowStartedAt` 算首次延迟；AwaitReminder 等待 AnyOf(结束 Channel, Timer) 并显式 `hasTimerFired()`；SendReminder 单独一个 Step，带有界重试和失败路由 SkipFailedReminder。
- 第 1 项：等待与发送拆成两个 Step，按评分规则 2 视为等价设计通过；SendReminder 用 `executeLoadChannels` 检查待处理的结束请求，有就不发送并回到等待，比 rubric 的接受简化更严。
- 第 2 项：两个 RPC 发布到一个带原因 payload 的 Channel（rubric 接受的替代）。
- reference 由 flowId + 输入中的序号构成，稳定；verify.ts 用 `skipTimer` 测试，并模拟网关超时验证同一 reference 只发一次。
- 解析器：DST 空档被当作可读并顺延到空档之后，而不是 unreadable；prompt 未规定，不计分。
- 没有 Dex 规则违反。rubric 没覆盖的：SkipFailedReminder 在网关持续失败时放弃这一条提醒并计入 skippedCount，是合理的业务选择。
- 同语言对比（与 e887c130）：两者都把等待与发送拆成两个 Step，第 1 项判分一致；本 run 命名全部是领域名。

9/9
