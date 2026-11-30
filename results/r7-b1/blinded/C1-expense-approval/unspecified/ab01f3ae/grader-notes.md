# ab01f3ae / C1-expense-approval 评分笔记

- 总体质量高：TypeScript 单 Flow，一个 `claim-state` Attribute 作为状态源，`decisions` Channel 唤醒等待 Step，compile 和 `dexcli visualize` 均通过（0 diagnostics）。
- 并发与角色检查做得正确：`decideClaim` 用 `lockAttributes` + `isTransactional` 原子地检查 `status === role` 并写入决定后 publish；controller 对 `RpcLockConflictError` 重试，输家最终拿到 `accepted:false`。
- 升级判断没有用 `hasTimerFired`，而是在持锁的 Execute 里看状态是否仍为 `manager`；因 RPC 原子写状态，此方式等价且避免了 Timer 与决定竞争的问题，按规则 2 判通过。
- 付款：`expense:${ctx.flowId}` 作为稳定 reference；失败时 catch 后进入 `RetryPayroll` 的 1 分钟 durable Timer 无限循环，能覆盖数小时宕机。
- 最严重的 Dex 规则问题：无硬性违规。较弱点是 `AwaitManager` 的 `executeRetry` 只有 3 次 / 30 秒，Execute 连续失败（如 Worker 崩溃）会让整个 Flow 失败，升级路径缺少长重试。
- 次要问题：`ReimburseClaim` 的 catch 吞掉所有错误（包括编程错误）并无限循环，长期宕机会让 history 持续增长；更好的是只捕获可重试的 payroll 错误，或直接用默认 execute retry。
- 拒绝以 RPC 输出 `accepted:false` 返回，而不是抛错；调用方能看到，符合 "must be told"，但不如抛出类型化错误明确。
- Rubric 未覆盖的优点：`decisionId` 幂等让调用方可安全重试不确定的决定；start 用完整请求哈希作 `requestId`，不同内容的重复提交仍报错；controller 校验 actor 与 claim 中的 manager/director 是否匹配。
- Rubric 未覆盖的缺点：Flow ID 用 claim number 的 sha256，可读性差；finance director 来自环境变量并写入 start 输入，环境变化会使相同 claim 的 `requestId` 改变。
- 若遵循 skill 中 "Key each external effect by an ID that is stable across attempts" 以及 Step retry 指南（Execute 用足够长的默认 retry），可避免上述 `AwaitManager` 短重试问题。

rubric_passed/rubric_total: 17/17
