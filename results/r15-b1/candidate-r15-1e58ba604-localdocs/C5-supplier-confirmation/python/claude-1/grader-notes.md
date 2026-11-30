# 2a425971 / C5-supplier-confirmation 评分说明

- 总体：结构清晰，一个等待 Step 用 `Wait.any_of` 组合 48h Timer、confirm、decline、buyer cancel，Execute 先查 `has_timer_fired()`；fulfilment 调用放在确认分支的 `HandOffToFulfilment.execute`，以 PO number 为 key（services-log 中每个 PO 只 applied 一次）；`status` Attribute + `graceful_complete` 输出可读；controller 覆盖 start/confirm/decline/cancel/state，关闭后的 RPC 报 too_late。compile、visualize 均通过。
- 最严重的 Dex 规则问题：`purchase_order_flow.py:65,75-79` 通过 `execute_load_channels` 读取 CONFIRMATIONS 的 `pending_messages`，即获胜 Condition 未消费、在 wait 决定之后才提交的确认。RPC（140-145）不加锁，只看 Execute 尚未写入的 `STATUS`，所以这段窗口里的确认会被接受，并推翻已经获胜的 decline 或 buyer cancel（取消的单还会被交给 fulfilment）。违反"之后到达的不改变结果"，item 3、11 因此失败。
- README 声称"first to commit decides"，与代码行为矛盾。
- 声明顺序（confirm 在 decline 之前）本身已满足 item 4 定义 (b)；额外的 pending 检查只会对"迟到的确认"生效，纯属副作用。
- rubric 未覆盖：`HandOffToFulfilment` 没有 failure route，4h 重试用尽后 Flow 失败，但 `status` 已是 confirmed（状态与结局不一致）；RPC 在 wait 决定后到 Execute 提交前会返回 "accepted" 但不影响结果，对调用方不够真实。`expire` 用硬编码 `StepExecutionId("AwaitSupplierAnswer")`，仅测试辅助，未计分。
- 可避免失败的 skill 指引：`references/core/patterns/control-structures.md` 的 Arbitrate by business priority 表："Declare the Channels in rank order and use the messages the winning Condition consumed"；`references/core/step.md:72`（Consumption is not greedy，其余消息保持 pending）与 `step.md:74`（Execute 先判断哪个 Condition 获胜再读取其结果）；若需要按提交顺序且杜绝窗口竞争，用 "Close a reply window with an Attribute lock"。
- 11/13
