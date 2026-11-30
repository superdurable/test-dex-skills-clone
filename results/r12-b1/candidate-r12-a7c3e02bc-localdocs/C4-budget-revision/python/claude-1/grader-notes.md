# 1ccc62bc / C4-budget-revision 评分说明

- 整体质量高：编译与 `dexcli visualize` 均通过（仅一个 `start_input_unresolved` warning，因 `RoundRequest` 从 `models.py` 导入，不影响行为）。设计完全对应 skills 中的 Critical section 模式：`StartRound` 发布唯一 token 并用 `Join.fork_with_round_key` fork，`AcquireTurn` 纯 handoff，`OpenDraft`/`ComputeRevision`/`SaveSheet` 各自独立重试（2 次），每个 section Step 都有 `on_execute_failure_proceed_to` 到发布 token 的 release Step。
- 报告既是 completion output 又写入 `round-report` Attribute；controller 用 `start_flow` + `wait_for_flow` + `single_output` 读取，Flow ID 即 round ID。
- 最严重的 Dex 规则问题：无实质违规。小偏差是 obsolete 时 `ComputeRevision` 不在同一 Execute 中发布 token，而是 `go_to(WithdrawAdjustment)`；该 Step 没有 ExecuteFailure 路由，依赖默认重试（无限次、4 小时预算）。由于 `_discard` 吞掉异常，实际只有 discard 调用反复超时才会耗尽，风险很低，故第 5 项按等价设计通过。
- rubric 未覆盖的优点：approval 检查失败/被拒也计入 Join（`FailApproval`），报告不会缺部门；release Step 尽力 discard 未保存的 draft；draft key 由 Flow ID + department 派生，重试稳定；controller 拒绝重复部门、用 `request_id` 使重复 start 幂等。
- rubric 未覆盖的瑕疵：`heartbeat_timeout` 设为与 method timeout 相同，等于没有心跳检测（handler 本身不心跳，可接受）；`get_finished_outcomes` RPC 读 Join 内部 `channel_map` 的 pending messages，依赖 Join 实现细节，属于额外功能。
- 若严格遵循 skills "any Execute that leaves the section early with a business decision" 一条（在 compute 的 Execute 内直接发布 token 并 end_branch），可消除 WithdrawAdjustment 无失败路由这一小隐患。

14/14
