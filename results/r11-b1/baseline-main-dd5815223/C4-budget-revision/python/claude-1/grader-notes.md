# 0fa5def1 / C4-budget-revision 评分说明

- 总体质量高：Python Flow 完整复现 critical-section 模式。单个 `budget-token` Channel 在 `StartRound` 发布一次，`EnterBudget` 用 `for_one` 交接，`OpenDraft`、`ComputeFigures`、`SaveSheet` 三个 Step 各自 `maximum_attempts=2`，所有区段 Step 的 `ExecuteFailure` 都路由到 `ReleaseAfterFailure`，退出时归还 token 并记录 outcome。汇总用 `DONE.for_n(N)` 实现，结果同时写成完成输出和 `round-report` Attribute。compile 和 visualize 都通过。
- 没有发现违反 Dex 规则的严重问题。所有 WaitFor 都只等 Channel，外部调用都在 Execute 里，没有取消区段 Step 的路径。
- rubric 没覆盖到的问题（不扣分）：`get_round_progress` 在运行中分支返回 `DONE.pending_messages(context)`（flow.py:311）。按 SDK 1.45.17 `channel.py:130`，这个方法返回的是 `ChannelMessage[DepartmentOutcome]`（字段为 `message_id` 和 `value`），但 `RoundProgress.finished` 声明的类型是 `list[DepartmentOutcome]`。controller 的 `main` 在 start 后立刻调用 `get_state`，这一步可能解码失败或拿到错误结构（未实际运行验证）。正确写法是 `[m.value for m in ...]`。skills 的 `dex-app-builder/references/python/primitives.md` 写了 `pending_messages` 的返回类型，照着做就能避免。
- 小瑕疵：`_release` 声明返回 `None`，实际却返回 `dead_end()`，调用方没有用到这个返回值。`ReleaseAfterFailure` 用的是默认重试（次数不限）。这里没问题，因为 `discard_draft` 是幂等的 fake；但如果它会持续失败，token 就会一直被占住。
- 做得比 rubric 要求更好的地方：增加了 `rejected` outcome 和审批检查失败路径（`RecordCheckFailure`），保证 N 条记录一定凑齐；start 带 `request_id` 并设置 `ignore_already_started`，重复启动是幂等的；失败或撤回时会丢弃 draft；附带 `check_exclusion.py`，验证各调整的应用区间不重叠。
- rubric 的盲点：没有检查 RPC 或状态读取的返回类型是否正确，也没有检查 release Step 自身失败时 token 是否安全。

rubric_passed/rubric_total = 14/14
