# C19 / 83a01443 评分笔记

- 总体质量：高。采用 top-level 子 Flow（`GradingJob`，Flow ID = grading number）+ 单一 dispatcher（`DispatchSheets`）+ 锁住的 `progress` 计数器，并发上限 10、2,000 等待上限、结束规则都在同一把 Attribute 锁下串行化，等价于参考答案的 worker 池 + `ForceCompleteIfChannelsEmpty`。两个交替 Channel 正确处理了默认 1,000 条的 Channel 限制。
- 结束规则：`RecordOutcome` 在 `beingGraded==1 && waiting==0` 时同一 commit 里写 CLOSED 并 `forceComplete`；`waiting` 是与 publish/delete 原子更新的锁内计数，`submitSheet` 也持同一把锁，所以竞争中的 sheet 不会丢，这不是 rubric 所说的"代码里查 Channel size 再完成"的失败模式。
- 最严重的 Dex 规则问题：`CheckGrading` 用 1 秒的 WaitFor Timer 轮询子 Flow，而单次评分可达一小时，每张卷子最多约 3,600 次 Step 执行写入 history，10 路并发、2,000+ 张卷时 history 极重。skill `patterns.md#polling` 说 Timer 形态适合长间隔，短间隔应选 long-running Step heartbeat；`flow.md#child-jobs-with-their-own-identity` 推荐子 Flow 通过父 RPC 回报结果、Timer 只做低频 reconcile。
- 次要问题：`StartGrading` 遇到 `FlowAlreadyStartedException`（另一个逻辑请求占用同号）时记入 `failed`，skill 要求记为独立的 rejected 状态，"never ended or failed"。
- 范围外扩展：自行加入 regrade 协调 Flow（`regrades-<session>`，永不自动结束，receipts/pendingRegrades 持续增长），prompt 未要求，未计分，但增加了复杂度和长期运行的 Flow。
- `StartGrading` 重试总时长耗尽（12h）后无恢复路径，slot 会泄漏、session 可能卡住；`dexcli visualize` 的 `locked_method_external_call` 警告是误报（只调用了 record accessor）。
- rubric 遗漏：未考察子 Flow 等待方式的成本（轮询间隔/回报 RPC），也未考察已启动冲突时的 rejected 记录语义。
- 若遵循 skill：按 `flow.md` 的 Channel/直接记录回报变体，并用分钟级 reconcile Timer，即可避免 history 膨胀；按同节规则把冲突记为 rejected 而非 failed。

rubric_passed/rubric_total: 9/9
