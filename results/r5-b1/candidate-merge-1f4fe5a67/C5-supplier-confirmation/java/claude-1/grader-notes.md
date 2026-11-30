# c214ca94 (Java) 评分笔记

- 总体质量高：一个等待 Step 用 `Wait.anyOf(Timer 48h, confirmations, declines, cancellations)` 决策一次，结果写入 `purchase-order-outcome` Attribute 并作为 completion output。
- 履约在独立 Step `HandOffToFulfilment` 中，以 Flow ID 作幂等键，有有界重试和失败路由 `RecordFulfilmentHandOffFailure`。
- Controller 捕获 `FlowNotActiveOrNotFoundException|FlowClosingException`，迟到的回答返回 accepted=false，读取 Attribute 作为结果。
- 48 小时是常量 `SUPPLIER_ANSWER_WINDOW`，测试用 `skipTimer` 而非缩短时长，符合 owner 规则。
- 没有发现 Dex 规则违规。小问题（rubric 未覆盖）：RPC 在发布前读 outcome Attribute 只是快照检查，不能替代等待 Step 的决定，但不会造成错误；`act()` 里有 5 秒轮询，属于 controller 便利逻辑。
- Timer 在 anyOf 中第一个声明并命名 `supplier-answer-deadline`，因为 `skipTimer` 按 ID 选择，符合 core/timer.md:20。

13/13
