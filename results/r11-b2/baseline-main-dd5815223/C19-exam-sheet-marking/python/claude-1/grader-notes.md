# C19 评分笔记（run 8551a91c）

- 总体质量高：会话 Flow + 10 个固定 worker 循环（`TakeSheet -> StartGrading -> AwaitGrading -> Record*`），评分作业是顶层 `GradeSheetFlow`（Flow ID 即 grading number），由注入的 Client 以稳定 Flow ID、request_id、DISALLOW 和 Flow timeout 启动，并用 WaitFor Timer 轮询持久等待。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是用单个 `COUNTERS` Attribute（accepted/grading/graded/failed），由 RPC、首个 Step、`TakeSheet`、`Record*` 共用同一把锁；RPC 在 publish 的同一 commit 里 accepted+1，Record 在锁下看到 accepted==graded+failed 才 `force_complete`。这与参考方案保证等价（锁下快照、RPC 冲突即失败），且不在代码里检查 Channel size，判为通过。
- 2,000 上限用锁下计数做硬上限（计数 >= Channel 实际总量，保守），并拆成两个 1,000 上限的 Channel；空首批按 skill 的 intake gate（`opened` 标志）处理，开门前的 RPC 被拒，不会丢件。
- 最严重的 Dex 规则问题（边缘情况，未扣分）：`StartGrading`/`AwaitGrading` 的 `on_execute_failure_proceed_to(RecordGradingFailure)` 在 Client 调用持续失败约 1 小时后会把 sheet 记为 failed 并释放 slot，而子 Flow 可能仍在运行，此时会超过 10 个并发许可，且会话可能在评分仍在进行时结束。按 skill flow.md「Never mark downstream work complete only because its start succeeded」及 reconcile 规则，失败路线应先 reconcile 子 Flow 的终态或 stop 它再释放 slot。
- 其他小问题：`dexcli visualize` 报 `lock_requirement_not_declared`（未声明 writes_require_lock，skill 只把它列为可选检查）；`locked_method_external_call` 是对纯构造函数的误报。会话轮询每 15 秒一次 Step 执行，历史随评分时长增长，但有 3h Flow timeout 兜底。
- rubric 未覆盖的优点：评分作业有完整的超时预算（75 min x 2 次 < 3h Flow timeout），失败计为 `failed` 单独上报；controller 对锁冲突做有界退避。rubric 未覆盖的缺点：重复 sheet ID 会被计两次、共用一个评分作业（README 已声明为假设）；未做已启动作业的身份校验（属 run 绑定的业务选择，不计分）。
- 若遵循 skill「Child jobs with their own identity」中的 reconcile 规则（失败路线读子 Flow 终态或 StopFlow 后再记录），可避免上述 slot 提前释放问题。

rubric_passed/rubric_total: 9/9
