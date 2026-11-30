# 160ddbe1 / C4-budget-revision 评分备注

- 整体质量高：编译和 `dexcli visualize` 都通过。审批检查用 `goToMany` 并行执行。open、compute、save 是三个独立 Step，各自 `maximumAttempts: 2`。save 重试复用已算好的 figures。报告既是完成输出，也是 `round-state` Attribute。`.local/verified-final.json` 里五个部门的应用时间段互不重叠，结果与 prompt 一致。
- 设计与参考不同：没有用 token Channel，而是用"单一持久消费者"。`readyAdjustments` 当作队列，只有一条 `TakeReadyAdjustment` 链串行处理，`RecordAdjustmentOutcome` 处理完再回到 `TakeReadyAdjustment`。从结构上就保证同一时间只有一个调整处于 open 到 save 之间，不会丢失或重复，也没有竞态，所以 item 2/4/5/7/13 都按等价机制判通过。
- `roundState` 是对整个 JSON 做 read-modify-write，但只有消费者这一条链会写它（审批分支只 publish 到 Channel），所以没有 skill `core/attribute.md` 说的丢更新问题。
- 没有发现严重的 Dex 规则违反。小问题：`TakeReadyAdjustment` 和 `RecordApplicationFailure` 在不变式被破坏时会 throw，但没有 ExecuteFailure 路由。一旦触发，默认重试会卡住整个队列。正常输入下触发不到，只是防御性代码。
- rubric 没覆盖的优点：输入校验严格（重复部门、整数分），`requestId` 让 start 幂等，失败原因和失败阶段写进了报告，审批失败也计入报告。
- rubric 没覆盖的风险：每个长时间审批 Execute 都占一个 worker 槽位（最长 6 小时）。部门数超过 slots-1 时，消费者链会被饿住。README 写了这一点，但代码只在启动时检查 slots >= 2。
- rubric 默认用 token 模式，对"单消费者队列"这种同样正确的串行化设计没有明确说法。以后可以把它列进 acceptable alternatives。
- 没有失败项，所以没有需要指出的 skill 指引。

rubric_passed/rubric_total: 14/14
