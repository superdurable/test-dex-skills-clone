# C18 / 0b4ee2e5 评分笔记

- 总体质量高：三个 Flow 分工清楚（SubmissionFlow、VendorAccountFlow、TranslationJobFlow），25 个固定 worker Step 加 `REQUESTS.for_one()` 做并发上限，`send_request` 在 500 处拒绝，sha256 % 4 路由，翻译任务是 top-level Flow（ID 由提交号派生，vendor key 为提交号），重开时用 `ALLOW_IF_NOT_RUNNING` 并把文档作为 start input。compile 和 visualize 都通过，还带真实 server 测试。
- 关闭 intake 的写法正是 SDK 文档推荐的 `Wait.any_of(REQUESTS.for_one(), graceful_completion_requested())` + 先处理消息再 `dead_end`，空闲 worker 能结束，run 能关闭。
- 最严重的问题（item 4 失败）：`ReturnRequest` 把等待中的文档交回时用 `Submission(request, attempt=0, ...)`（account_flow.py:79），新的 SubmissionFlow 第一次 offer 的 `request_id` 是 `offer:<n>:0`（submission_flow.py:35），与原提交被接受的那次 offer 相同。交回发生在某个 worker 结束翻译后，其他 worker 往往还要翻译数小时，旧 run 仍在运行；`send_request` 是 locking RPC，同一 Flow run 上重复的 request ID 会在不跑 handler 的情况下直接返回记录的 `True`（dex rpc_invoke_options.py:48-56），于是交回的 SubmissionFlow 以"已接受"完成，文档丢失。测试 `test_close_intake_drains_and_new_document_reopens` 让 25 个翻译同时结束，旧 run 在 4 秒延迟前已关闭，所以没测到这个路径。
- 对应 skill 规则：rpc.md "Retries and request identity"（同一个逻辑调用才复用 request ID）以及 SKILL.md 里 "a deliberate reopen is a new start request with a new Request ID"；交回是新的逻辑 offer，应该用新的 ID（例如带上 account run ID 或延续 attempt）。
- 次要问题：`HandleRequest` 的 execute 锁住 `intake-closed`，`close_intake` RPC 与之冲突时会得到 `RpcLockConflictError`，controller 的 `close_account_intake` 没有重试（submission 那边有处理）。visualize 的 `locked_method_external_call` 是误报（只构造 `JobClaim`）。
- item 6 用 durable Timer 自循环代替 Step retry policy 重新 offer，属于同等保证的等价机制，判通过。
- rubric 遗漏的优点：子任务完全按 skill 的 top-level child Flow 模式做了 report RPC（`report:<flow>:<run>`）、按 run ID 认领、reconcile Timer 处理被 stop 或超时的任务，并在 already-started 时记录 rejected 而不等待别人的 run；rubric 没有对此打分。
- rubric 遗漏的风险：rubric item 4 只要求"交回是 durable 的"，没有要求检查交回后的 offer 是否会被 request ID 去重吞掉。

8/9
