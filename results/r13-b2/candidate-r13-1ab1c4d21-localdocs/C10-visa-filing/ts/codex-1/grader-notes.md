# 6642a396 / C10-visa-filing 评分说明

- 总体质量较高：TypeScript 编译和 `dexcli visualize` 都通过（2 个 `locked_method_external_call` warning）。调用的是提供的服务，没有自己写 stand-in。轮询用 WaitFor Timer 形态，并把 `context.cancellationSignal` 和 5s fetch timeout 传给每次调用。3 天期限用一个提交时启动的独立 `CheckDeadline` Timer Step 实现。14 天期限用 Flow timeout 加 HANDLER 策略实现。控制器用 `waitForAttributeMatch` 盯 `application-revision`，先读 Attribute 再推送 SSE。
- 最严重的 Dex 规则违反（第 10 项）：`PollSecurityCheck` 和 `SubmitApplication` 的 Execute 声明了 `application-state` 锁，而 RPC `choosePickupSlot` 也拿这把锁，两者都在持锁时调用 portal（`services.check` / `services.submit`）。portal 慢或重试期间 RPC 会收到 lock conflict。visualize 已经报了 warning，agent 没有处理。
- rubric 没覆盖、但值得注意的地方：
  - `check overdue` 之后轮询还在继续。之后如果 approved，`PollSecurityCheck` 会把 status 覆盖成 `awaiting pickup slot`，所以 overdue 不是终态。prompt 没有明确要求 overdue 结束申请，这里不扣分，但业务语义存疑。
  - `reachedApplicationDeadline` 用 Worker 时钟比较 14 天，并在多个 Step 里 `deadEnd`，与 Flow timeout 重复。Worker 时钟比服务器快时，Step 可能在 handler 触发前就提前结束，属于多余的风险。
  - 通知用 `Idempotency-Key` header，但提供的通知服务不认这个 header。重复执行会再发一次通知，这一点和 Python 参考答案相同，可以接受。
  - 好的方面：轮询查询失败走正常分支，不会因为重试预算用完而终止轮询；锁冲突在控制器里映射成 503 和 Retry-After。
- 能避免失败的 skill 规则：`dex-app-builder/references/core/attribute.md`（第 47 行附近）写明，Execute 声明了 RPC 也拿的锁时，应在持锁 Step 里决策并提交，再在下一个不持锁的 Step 里做外部调用。按这条做，并处理 visualize 的 `locked_method_external_call` 提示，就能通过第 10 项。轮询 Step 本来就不需要锁：可以把状态变化交给一个持锁的短提交 Step，像参考答案的 `RecordCheckStatus` 那样。

rubric_passed/rubric_total: 10/11
