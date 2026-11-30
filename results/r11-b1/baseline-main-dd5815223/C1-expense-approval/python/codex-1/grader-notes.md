# C1-expense-approval / run 42263679 评分备注

- 整体质量高：`AssessClaim` 按 50_000 cents 分支；`AwaitManager` 用 `Wait.any_of(Channel, Timer)`，`execute` 检查 `has_timer_fired()` 后升级；`AwaitFinanceDirector` 只等 Channel；`record_decision` 是带 `STATUS.lock()` 的 transactional RPC，先检查角色和 awaiting 状态，再在同一次提交里写状态并 publish；付款放在 Step `execute` 里，reference 用 `context.flow_id`。
- 没有发现严重违反 Dex 规则的地方。
- 记录（不扣分）：`AwaitManager.wait_for` 用 `datetime.now()` 计算 Timer 时长，即 `flow_started_at + 3d - now`。截止时间锚定在 Dex 记录的 Flow 开始时间上，结果等价，最多受 Worker 时钟偏差和 1 秒精度影响。按 rubric 的时钟判断规则，这只记录不扣分。
- 记录（不扣分）：RPC 用本机时钟对比 Dex 记录的截止时间来拒绝迟到的经理决定（expense_flow.py:230）。skill 允许“比较时钟和已存储的截止时间来校验请求”。
- `execute` 先看 `has_timer_fired()` 再看状态，没有从“状态未决”推断 Timer 已触发，符合 skill 中 reply window 的规则。Timer 和决定同时就绪时，已提交的决定仍然有效，README 也说明了这一点。
- 次要风险：`AwaitManager` 的 execute retry 只有 4 次、30s，也没有失败路由。Execute 很轻，但遇到锁竞争或短暂故障时会让 Flow 失败；用默认重试更稳。
- 次要：`dexcli visualize` 给出 2 个 `lock_requirement_not_declared` 警告（status 和 decision 没声明 `writes_require_lock`）。逐一核对后没有实际竞争：`AssessClaim` 和 `ReimburseClaim` 写入时，RPC 都会因状态不符而拒绝。但声明锁要求能让分析器证明这一点。
- 次要：付款最终失败（force_fail）时 status 仍是 `approved`，没有单独的失败状态。rubric 没有覆盖这一点。
- rubric 没覆盖的优点：controller 对重复提交有区分（内容相同的重复提交挂到原 run 上，内容不同则报冲突）；RPC 的 request_id 支持调用方重试；锁冲突有有界退避；查询有可见性校验；付款失败路由会区分可重试和不可重试的错误。
- 能避免上述次要问题的 skill 指引：dex-app-builder/SKILL.md 里“Deadlines that trigger work are durable Timers”一条（Timer 时长直接用业务时长即可），以及 Python primitives 里关于 lock 声明和 retry 默认值的说明。

rubric_passed/rubric_total: 16/16
