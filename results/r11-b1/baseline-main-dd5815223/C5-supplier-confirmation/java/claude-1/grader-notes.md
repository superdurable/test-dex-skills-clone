# bb788350 C5-supplier-confirmation 评分说明

- 总体质量高：单个等待 Step `AwaitSupplierAnswer` 用 `Wait.anyOf` 竞争 48h Timer、确认、拒绝、买方取消四个 Condition，`execute` 先查 `hasTimerFired()` 再按声明顺序查 Channel，符合 deferred-choice 模式；编译和 `dexcli visualize` 均通过。
- "同一时刻"采用定义 (b)：`confirmations` 在 `declines` 之前声明，Javadoc 明确说明了该定义；确认履约在独立 Step `HandOffToFulfilment`，有重试和失败路由 `RecordHandoffFailure`，引用由 PO 号派生。
- 结果写入 `outcome` Attribute（并作为 `FinalOutcome` 完成输出），controller 用 `client.getAttributes` 读取，关闭后仍可读；关闭后的 RPC 异常被捕获并返回最终结果（409）。
- 未发现 Dex 规则违规。
- rubric 未覆盖的小问题：RPC 与 `execute` 共享 `outcome` 锁，但 `outcome` 只在 `execute` 写入，所以在 wait 已决出到 `execute` 提交之间，迟到的 RPC 仍会返回 `accepted=true` 却不会改变结果；README 中 "late answers are refused" 略有夸大。controller 随后读状态，用户可看到真实结果，不影响正确性。若要严格拒绝，需按 skill 的 "Close a reply window with an Attribute lock" 在 RPC 中关窗口（定义 (a)）。
- rubric 未覆盖的优点：`requestId` + `ignoreAlreadyStarted` 让重复下单幂等；区分了 `TIMEOUT` 与 `BUYER_CANCELLED` 原因；Timer 优先于 Channel 的选择顺序与 `execute` 检查顺序一致。
- 无失败项，无需额外 skill 指引。

13/13
