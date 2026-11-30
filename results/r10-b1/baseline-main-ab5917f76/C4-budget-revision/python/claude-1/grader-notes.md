# 9a71f8ce / C4-budget-revision 评分笔记

- 整体质量高：Python Flow `BudgetRevisionRound` 用 Join `fork` 并行检查，单个 `ledger-token` Channel 实现跨 Step 临界区，结构与 skills 的 critical-section 模式一致；compile 和 `dexcli visualize` 均通过，无诊断。
- 临界区出口完整：`EnterLedger`（纯 handoff）、`OpenDraft`、`ComputeRevision`、`SaveSheet` 都配 `on_execute_failure_proceed_to(ReleaseAfterFailure)`；withdrawn 在 `ComputeRevision` 同一 Execute 里还 token 并 `end_branch`；token 只在 `OpenRound` 发布一次。
- 每个 stage 独立 Step、`maximum_attempts=2`，save 失败只重试 `SaveSheet`。报告既是完成输出，也存在 `round-report` Attribute；controller 用 `start_flow` + `wait_for_flow` + `get_attributes`，Flow ID 按 round 派生，没有多余的 RPC。
- 最严重的 Dex 规则问题（轻微，rubric 未覆盖）：`async def execute` 里直接同步调用 `services.*`（flow.py:138,174,188,210）。skills `python.md` 规定 async handler 里不能用阻塞调用，要用 async I/O 或 `asyncio.to_thread`。fake 是瞬时返回，所以当前无害，README 也承认了这点；换成真实的慢服务（compute 要几分钟）就会卡住 Worker 上所有 handler。遵循 python.md 第 69 行的规则就能避免。
- rubric 未覆盖、做得好的地方：空列表直接完成且不发 token；check 失败另走 `RecordCheckFailure`，这条路径不碰 token；start 用 `request_id` 加 `ignore_already_started` 做幂等；branch 按 index 排序。
- rubric 未覆盖、值得商榷的地方：`CheckApproval` 用一个长达 12h 的 Execute 等审批，会占用 Worker slot（README 写明 256 个 slot）。这是一个已经说明过的取舍，不算违规。
- 没有失败项，所以不需要追溯哪条 skill 规则能避免失败。
- 14/14
