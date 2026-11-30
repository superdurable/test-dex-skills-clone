# C10-visa-filing / run 15379244 评分笔记

- 总体质量较高：Flow 结构清晰，提交用 `context.flow_id` 作幂等 reference，5 次重试后经 `on_execute_failure_proceed_to` 记录 `submission failed`；polling 用 WaitFor Timer 形态，WaitFor 只读 Attribute，查询在 Execute；14 天 Flow timeout + `FlowTimeoutPolicy.HANDLER`，handler 记 `expired`、取消其他 Step、按 reference 撤案并通知旅客。
- 最严重的 Dex 规则问题（item 4 fail）：3 天截止时间是 Worker 时钟算出的 `check_due_at`（visa_flow.py:119），存入 STATE 后每轮从时间戳重新推算剩余 Timer（visa_flow.py:158-160），且只有查询成功后才判断超期（visa_flow.py:181）。没有独立 watchdog，查询持续失败重试时 `check overdue` 会被推迟。
- 若遵循 `dex-app-builder/SKILL.md:269` 和 `references/core/patterns.md` 的 Deadline watchdog（与 polling Step 并行的 Step 等 `Timer(3d)`，和结果 Step 共享锁，"Never re-derive the remaining time from a stored timestamp"），即可避免该失败。
- item 6：方案没有 Stream，改用 `CHECK_REVISION` 水位 + STATE 中完整 `check_history` + `wait_for_attribute_match`；revision 与 history 同一次 Execute 提交，watch 读出所有中间状态，按"等价机制"规则判 pass。这比 best-effort Stream 更持久，rubric 未奖励这一点。
- 未计分但值得注意：同步 Python 的 `check_status` 调用没有 client timeout（skills 建议给不能观察 cancellation 的调用设置自身超时）；查询持续报错时默认重试预算耗尽会让 Flow 失败而非进入业务状态。
- `dexcli visualize` 对 `pickup-claim` 报 `lock_requirement_not_declared` 警告（RPC 读写同一 Attribute 未声明 writes_require_lock），影响小，rubric 未覆盖。
- PollSecurityCheck/SubmitApplication 在 STATE 锁下做外部调用，RPC 不拿该锁，符合规则；但 timeout handler 也拿 STATE 锁，会等卡住的查询结束。
- 超期后仍继续 polling、迟到的 approved/refused 仍可结案，业务上合理。

rubric: 10/11
