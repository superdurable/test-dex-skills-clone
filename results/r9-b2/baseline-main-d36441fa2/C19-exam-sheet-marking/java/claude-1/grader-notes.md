# C19 7d4d19ae 评分笔记

- 总体质量高：Java 编译与 `dexcli visualize` 都通过。设计选择顶层 `SheetGradingFlow`（Flow ID = 评分编号），基本按 skill 的 "Child jobs with their own identity" 实现：稳定 Flow ID、Request ID、`DISALLOW`、Flow timeout、ChannelMap 报告加 reconcile Timer。
- 结束规则没用 `ForceCompleteIfChannelsEmpty`，而是把等待队列放在 `waitingSheets` AttributeMap，计数放在 `tally` 里，admission RPC、TakeSheet、RecordSheetResult 都持同一把 `tally` 锁，再加 `ended` 标志。这和参考答案的保证等价：被接收的 sheet 一定先计数后结束，结束后的请求一定被拒绝。
- 2,000 上限用加锁的 RPC 预留实现，符合 patterns.md "A hard limit needs atomic admission"；锁冲突由 controller 重试，最后返回 429 BUSY。
- 最严重的 Dex 规则偏差（概率低）：`StartGrading` 捕获 `FlowAlreadyStartedException` 后把它记成 failed（MarkingSessionFlow.java:288-291）。skill 要求记成 rejected 状态，不计为 ended/failed，也不计数。按 sheet 去重后，这条路径在实践中几乎走不到。
- 次要问题：`AwaitGrading` 按 Flow ID 读 `gradingStatus` 后没有再 describe 一次确认 run ID（skill reconcile 第 3 步）；marker 恰好在这时 regrade，可能把一张已评好的 sheet 记成 failed。
- 成本问题：reconcile 间隔只有 30 s。评分最长一小时，每张 sheet 会在 session history 里留下约 120 轮 Step，2,000 张以上的 session history 会很大。完成时已经有 report 唤醒，间隔可以取几分钟。另外 RPC 和 TakeSheet 每次都加载整个 `waitingSheets`（最多 2,000 条），只读一个 key 也是如此。
- 作者说 Channel 最多只能挂 1,000 条消息，本次未核实；不论真假，改用 AttributeMap 都是正确的设计，不影响评分。
- rubric 没覆盖的优点：重复 sheet 去重（`acceptedSheets`），评分 Flow 的超时大于重试预算，评分失败走恢复 Step 后仍然报告并释放槽位，也实现了 regrade/查询（不计分）。
- rubric 的盲点：第 5、7 项写死了 Channel 机制，遇到 "锁住的 AttributeMap 队列加计数" 这种等价方案只能按等价原则判断；rubric 也没有检查 reconcile 轮询带来的 history 增长，以及 already-started 分支的处理方式。
- 如果遵循 flow.md "Child jobs with their own identity" 的 rejected-state 规则和 reconcile 第 3 步，上面两个偏差都能避免。
- rubric_passed/rubric_total = 9/9
