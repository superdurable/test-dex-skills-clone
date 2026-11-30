# C5 supplier-confirmation / run 58ed1b59 评分笔记

- 总体质量：高。单个 `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, buyerCancellations, Timer 48h)` 竞争，`execute` 先查 `hasTimerFired()` 再按声明顺序查 Channel，同刻优先级用定义 (b)（`AnyOf` 声明顺序）。RPC 只在 `po-outcome` 锁下读状态并 publish，fulfilment 只在确认分支的 Step 里调用，key 取 Flow ID。买家取消走 Channel + 同一 `AnyOf`，没有 `StopFlow`。结果写入 `po-outcome` Attribute 并作为 completion output，Controller 用 `getAttributes` 读，关闭后也能读。编译和 visualize 都通过（只有 start input 未解析的 2 条 warning）。
- 最严重的 Dex 规则问题：没有硬性违规。较明显的瑕疵是 RPC 的“窗口”不是真正的 reply window：wait 已经被决定（比如 decline 或 Timer 赢了）但 `execute` 还没写 `po-outcome` 之前，后到的答复仍返回 `AnswerReceipt(accepted=true)`，而 `AnswerReceipt` 的注释说“will be considered”，这对调用方有误导（结果本身不变，所以第 3 条仍然通过）。skills（SKILL.md “Deadlines race in one waiting Step” 和 patterns.md “Close a reply window with an Attribute lock”）已说明：Timer 赢后到 Execute 之前提交的答复 RPC 仍会成功；要让回执准确，就该用锁住的窗口标志，由第一个答复关闭它。
- RPC 用 `Instant.now()` 对比 `getFlowStartedAt()+48h` 判断超时，而 Timer 从 wait 提交时开始计时。两者有微小偏差，`skipTimer` 测试捷径也会让两者不一致，但只影响回执，不影响结果。
- rubric 没覆盖的地方：(+) 用 `requestId`+`ignoreAlreadyStarted` 让启动可以安全重试；fulfilment 设了重试和 `onExecuteFailureProceedTo`；回执里带上最终结果。(-) fulfilment 重试耗尽后 `RecordHandOffFailure` 调 `forceFail`，所以已确认的订单这次 run 以失败结束（Attribute 仍是 CONFIRMED）。另外 `getPurchaseOrderState` RPC 没被使用，有点多余。
- 没有失败项，所以不需要额外的 skill 指引来避免。
- 13/13
