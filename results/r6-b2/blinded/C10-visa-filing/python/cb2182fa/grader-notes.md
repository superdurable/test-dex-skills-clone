# C10-visa-filing / cb2182fa 评分说明

- 总体质量高：结构与参考设计基本一致（提交 Execute + ExecuteFailure 恢复、单次 Execute 内轮询 + heartbeat、变化时短 Step `RecordCheck` 提交 `check-status` 并写 Stream、3 天 Timer watchdog 与轮询并行、14 天 Flow timeout handler、RPC + Channel 选取取件时段）。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`PollCheck` 设了 `RetryPolicy(maximum_attempts=5)` 并路由到 `CheckLookupFailed`（visa_flow.py:71、117-123），连续 5 次查询异常就以需求里没有的 "check lookup failed" 强制结束申请，绕过 3 天 watchdog。参考设计用不限次数 + 3 天 retry total duration，让临时错误不决定业务结果。它的 4 天 `execute_method_timeout` 也没有意义。
- 次要问题：`RecordCheck`/`CheckDeadline` 的过期分支返回 `graceful_complete(None)`（visa_flow.py:90、110），应为 `DeadEnd`；GracefulComplete 会请求关闭 Flow 并带一个空 output，好在当前路径基本不可达。
- 次要问题：Stream 在 `RecordCheck` 里写，不在轮询 Step 里写；Stream 消息不属于 commit，所以 `RecordCheck` 重试可能重复一条消息（Step 很短，影响小）。直播延迟只多一个短 Step。
- watchdog 用 Timer + approval 时 `with_canceling_steps(CheckDeadline)` + 共享 `check-status` 锁下的 OUTCOME 检查，代替参考里的 AnyOf(Timer, Channel)，保证相同（overdue 与完成不会同时生效），按等价机制判过。
- heartbeat 值是 status，但没用 `get_last_heartbeat_value` 作 checkpoint；因为起点读已提交的 `check-status`、Stream 只在提交 Step 中写，重试不会重复上报，判为等价。
- timeout handler 不检查 case number，总是按同一 reference（flow_id）withdraw，覆盖了"提交已被门户接受但未提交到 Dex"的情况，幂等；评分标准写的是"无 case number 时跳过"，按更强的等价设计判过。
- rubric 未覆盖：轮询 Step 的重试上限与未定义结局（见上）；Stream 写入位置导致的重复风险；控制器没有为新屏幕先用 `list_stream_messages` 取最新 resume token（只接受调用方传入），不影响评分。
- visualize 的 `lock_requirement_not_declared` 警告：所有 `outcome` 写入实际都在 `check-status` 锁下（handler 也在 controller.py:29 声明），只是没有声明 `writes_require_lock`；属提示级。
- 若遵循 skills `patterns.md#polling`（失败只由截止时间决定、checkpoint 用 lastHeartbeatValue）和 `step.md` 决策表（只结束本分支用 DeadEnd），可避免上述问题。
- 11/11
