# C19 dc83542f 评分说明

- 整体质量高：严格按 skill 的 "Child jobs with their own identity" 模式实现——`GradeSheetFlow` 是 top-level Flow（Flow ID = grading number），由 `StartGrading` 通过 Client 用稳定 ID、request_id、`IdReusePolicy.DISALLOW`、`ignore_already_started` 启动；子 Flow 用 `report:<id>` request_id 调父 RPC 回报，父 Flow 用 `GRADE_REPORTS` ChannelMap + 5 分钟 reconcile Timer 持久等待；失败经 `on_execute_failure_proceed_to(RecordScoringFailure)` 也会回报。
- 并发 10：固定 10 个 `TakeSheet` 分支；2,000 上限：`submit_sheets` 持 `COUNTS` lock，用 `accepted - started` 精确判断，并发 send 不会越界。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是"`graded + failed == accepted` 时在同一 commit 设 `ended` 并 `force_complete`"，admission RPC 持同一 lock、见 `ended` 返回 ENDED。这是正确的等价设计（admission 与结束判断串行，不丢 sheet），按评分规则 2 判通过。
- 可见性用锁内计数器经 Client Attribute read 得出 waiting/grading，比 Channel size 更精确且会话结束后仍可读，判等价通过。
- 最严重的 Dex 规则问题：无实质违规。小问题：(1) Client 和 SessionFlow 通过 `holder` dict + lambda provider 在构造后才填入（app.py:47-66），属于 late-bound 注入，可接受但不如构造时注入干净；(2) `sessionCounts` 未声明 lock requirement，visualize 给出 `lock_requirement_not_declared` warning（实际所有写者都持同一把 lock）；(3) `submit_sheets` 无 request_id，网络超时后重试可能重复 admission（lock conflict 重试是安全的）。
- 为绕过"单个 Channel 至多 1000 条 pending"把 waiting 拆成 4 个 shard 的 ChannelMap，增加了复杂度（Wait.any_of 动态条件导致 `dynamic_wait_condition` warning），该限制本评分未核实。
- rubric 未覆盖的优点：子 Flow 超时/重试耗尽后的 reconcile、grading number 被其他 sheet 占用时记为 FAILED、按 grading number 查询结果；未覆盖的风险：上面第 (3) 条的重复提交。
- 若遵循 skill `patterns.md#short-lived-parent` 的 `forceCompleteIfChannelsEmpty` 骨架，可更简单地达到同样保证；遵循 `core/flow.md` "Client injected through the Flow constructor" 可避免 holder 后置注入。

rubric_passed/rubric_total: 9/9
