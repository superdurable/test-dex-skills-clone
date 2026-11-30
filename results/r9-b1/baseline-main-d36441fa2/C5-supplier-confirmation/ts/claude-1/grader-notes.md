# 5194ee89 / C5-supplier-confirmation 评分说明

- 整体质量高：采用 rubric 第 4 条定义 (a)（回复窗口）。三个 RPC（confirm/decline/cancel）在 `answerWindowClosed.lock()` 下检查并关闭 `answer-window-closed`，同一 commit 里 publish 到各自 Channel；`AwaitSupplierAnswer` 的 Execute 用 `executeLockAttributes` 持有同一把锁，与 SKILL.md "Ranked events keep their business priority rule" 的 (a) 写法完全一致。
- Timer 分支先查 `hasTimerFired`，窗口已关时转 `RouteAnswerBeforeDeadline` 取已获准的回复（AnyOf 非贪婪消费，消息仍在队列里），窗口未关时关窗并 graceful complete 为 cancelled，正确处理"Timer 先被选中"的边界。
- 履约调用只在确认分支的 `FulfilPurchaseOrder` Execute 中，幂等键为 Flow ID；重试耗尽时走 `RecordHandoffFailure`，结果保持 confirmed 并记录失败，设计清楚。
- 控制器：Flow ID 由采购单号派生；RPC 对已关闭 Flow 返回 "closed"；结果通过 `getAttributes` 读取，关闭后也可读。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：(1) 对不存在的采购单调用 confirm/decline/cancel 也返回 "closed"（`FlowNotActiveOrNotFoundError` 同时表示"不存在"），调用方无法区分"未知订单"与"已定案"；(2) `outcomeCodec.decode` 直接强转、不校验；(3) 锁冲突重试 10 次后返回 "closed"，经推理在本设计中语义仍成立（持锁者必然已关窗或即将关窗），但依赖隐含不变式，未注释说明。
- rubric 未覆盖的优点：`scenarios.ts` 覆盖确认、拒绝、买方取消、Timer 到期（`skipTimer`）、并发 confirm/decline 只接受一个等场景；买方取消区分 `buyer` 与 `supplier-silent`。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 13/13
