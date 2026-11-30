# C10-visa-filing / cc6308bf 评分说明

- 整体质量高：提交用 `context.flow_id` 作 portal reference，retry 5 次后走 `on_execute_failure_proceed_to` 记录 `submission failed` 并通知 staff；轮询采用 WaitFor Timer 形态（WaitFor 只声明 Timer，Execute 做一次 lookup，短 Step 在 `STATE` lock 下提交变化）；3 天 watchdog 与轮询同时由 `go_to_many` 启动并共用 lock；14 天用 Flow timeout + `handle_timeout`；controller 用 `wait_for_attribute_match` 等 `visa-revision` 变化。
- 未发现严重的 Dex 规则违反。较小的问题：
  - `WithdrawExpiredCase`、`NotifyExpiredTraveler` 不加 `STATE` lock 就对 `visa-state`/`visa-revision` 做 read-modify-write（visa_flow.py:267-282）。handler 已取消其他 Step，RPC 在 `expired` 状态下不写入，所以目前没有实际竞争，但与"改受保护状态的 Step 都声明同一把 lock"的约定不一致。
  - 各 Step 用 Worker 时钟做 `application_deadline_passed` 检查并 `dead_end`，与 Flow timeout 重复。DeadEnd 不会关闭 Flow，handler 仍会运行，所以无害，但多余。
  - 3 天 deadline 由 Worker 时钟的 `submitted_at` 算出，存进 Attribute 后在 WaitFor 里换算成 Timer 时长。Timer 本身是持久的，误差只来自 Worker 时钟偏差。
- rubric 没覆盖的：overdue 不是终态，记录 `check overdue` 后仍继续轮询，之后的批准会把 phase 改成 pickup（README 有说明）。这与 skill 中 deadline watchdog"赢家写终态并取消对方"的做法不同，属于业务解读差异。
- 同样没覆盖的：`Scenario` 测试开关放在 Flow 的业务 input 里，visualize 报 `start_input_unresolved`。同步的 portal lookup 没有 client timeout（推荐项，不计分）。`PollSecurityCheck` 用默认 retry policy，lookup 长时间出错时 Flow 会失败，不会落到 `check overdue`。
- timeout handler 在没有 case number 时也按 submission reference 撤回。README 说明了理由（提交在途时也能撤回），可视为等价设计。
- 相关 skill 指引：`core/attribute.md` 关于 lock 的约定（对应第一点），`core/patterns.md`「Deadline watchdog」的终态写法（对应 overdue 的处理）。
- rubric_passed/rubric_total: 11/11
