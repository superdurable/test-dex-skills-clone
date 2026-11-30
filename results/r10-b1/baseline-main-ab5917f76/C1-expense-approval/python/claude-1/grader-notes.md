# 74d9f1f8 / C1-expense-approval 评分笔记

- 总体质量高：一个 `ExpenseClaimFlow`，金额分支、3 天 `AnyOf` Timer 升级、director 无期限等待、统一的 `ReimburseClaim` 付款 Step，结构清晰；compile 和 `dexcli visualize` 均通过（0 error）。
- 并发决策采用 skills 中 reply-window 模式：transactional `decide_claim` 与各决策 Step 共用 `decision-window` lock，RPC 内原子地检查并关闭窗口，败者拿到 `accepted=False` 的明确原因；锁冲突由 controller 有界退避重试，符合 attribute.md 规则。
- 还处理了 Timer 赢但锁前已接受的经理决定（`TakeLateManagerDecision`），与 patterns.md「window 不是 Timer 瞬间的硬截止」一致，调用方得到的回答始终真实。
- 付款 reference 为 `expense-claim-<claim_number>`，retry 无限次数、2 天总时长，之后有 `RecordPaymentFailure` -> `AwaitPaymentRetry` 人工重试路由，不会误标 paid。
- 最严重的 Dex 规则问题：无。仅有 visualize 的两个 `lock_requirement_not_declared` warning（`decision-window`、`payment-note` 未声明 writes_require_lock）；所有写入方实际都声明了同一把锁，skills 也未要求此声明，属轻微。
- rubric 未覆盖的优点：RPC 校验 actor 是该 claim 的 manager；start 用 claim 内容 hash 作 `request_id` + `ignore_already_started`，同号不同内容会报 `DuplicateClaimError`；state 读取用 `get_attributes`，等待用 `wait_for_attribute_match` 而非轮询。
- rubric 未覆盖的小缺点：拒绝以 `RPCResult(DecisionReceipt(False, ...))` 返回而非错误，调用方必须检查 `accepted`；finance director 身份未校验（README 已说明 auth 不在范围）；锁内 Step 的 `SHORT_LOCKED`（3 次/30s）无失败路由，但这些 Step 只写 Attribute，风险很低。
- 金额以 cents 存储，500.00 恰好自动批准，与 rubric 的 `> 500` 要求一致。
- 无失败项，因此无需引用补救的 skill 指引。

rubric: 16/16
