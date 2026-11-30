# 68e70680 / C5-supplier-confirmation 评分笔记

- 整体质量高：一个等待 Step `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, buyerCancellations, Timer 48h)` 竞争，Execute 先查 `hasTimerFired`，确认优先于拒绝；三种结果以 `gracefulComplete` 输出并写入 outcome Attribute，controller 通过 `getAttributes` 读取，Flow 关闭后也可读。
- 额外实现了 skills 中的 "Close a reply window with an Attribute lock"：RPC 与 Execute 共用 `reply-window-closed` 锁，Execute 有短重试预算（`src/flow.ts:77-80`），Timer 获胜但已有排队答复时用 size 检查进入 `ResolveQueuedAnswer`，与 skills 写法一致。
- 最严重的 Dex 规则偏差：RPC 在 `queueAnswer`（`src/flow.ts:266-272`）里只检查窗口、不在第一个答复时关闭窗口，违背 skills "Close the window in the reply RPC and in the Execute on every branch"。后果：决定之前先后到达的两个答复（例如 confirm 与 decline，或 confirm 与 buyer cancel）都会收到 `accepted: true`，其中一个从未生效，调用方得到不真实的回执。这样做保住了"同时到达时确认优先"（按声明顺序），但 skills 的 "Arbitrate by business priority" 已说明这两种策略需显式二选一，该方案没有在回执上区分。
- 结果不变性没问题：落选消息留在 Channel，无后续 Step 消费；决定后迟到的答复由窗口拒绝。
- 履约 Step 使用稳定幂等键 `${flowId}:fulfilment-handoff`，并配 `ExecuteFailure.proceedTo(RecordHandoffFailure)`，永久失败时仍保持 confirmed，合理。
- 小问题：buyer cancel 复用 `Answer` codec（类型名不够贴切）；`main.ts` 用 `setTimeout` 1 秒后读状态，演示可能读到 awaiting-answer；visualize 有 1 个 `start_input_unresolved` warning（`PurchaseOrder` 定义在另一个文件）。
- rubric 遗漏：没有检查"决定前的多个答复是否都被告知 accepted"这一回执真实性问题，也没有对 reply-window lock 加分；本方案在这两点上一好一坏。
- 若遵循 skills `references/core/patterns.md` 中 reply-window 规则"第一个答复在 RPC 内关闭窗口"，或明确采用 business-priority 仲裁并回执 "received"，即可避免上述偏差。

rubric_passed/rubric_total: 13/13
