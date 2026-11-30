# C1-expense-approval / 2418c185 评分笔记

- 整体质量高：一个 `claim-state` Attribute 加一个 `decision-ready` Channel，transactional RPC 锁住状态、校验 role 和 actor、写入决定再 publish；`AwaitManager` 用 `Wait.any_of(Channel, Timer)`，Execute 带同一把锁，正是 skill 里"Close a reply window with an Attribute lock"的做法，计时器与决定的竞争处理正确。
- 支付在 `PayClaim.execute` 中，reference 为 `expense-claim:<claim_number>`，稳定；超时或连接失败走 1 分钟的 durable Timer 循环，可覆盖数小时宕机。controller 用 `start_flow`（DISALLOW + request_id + ignore_already_started）、`invoke_rpc`、`get_attributes`，均符合要求。
- 最严重的 Dex 规则问题（轻微）：`PayClaim.execute` 不加锁就对 `claim-state` 做读改写，dexcli 报 `lock_requirement_not_declared`；实际上此时 RPC 已因状态不是 awaiting 而拒绝写入，所以没有真实竞争，但应声明 `writes_require_lock` 或用 blind write。
- 其他小问题：`AwaitManager.wait_for` 用 `datetime.now()` 计算剩余时长（锚定 `flow_started_at + 3 days`），属于 skill 允许的"计算 schedule"，但直接用 `Timer.by_duration(timedelta(days=3))` 更简单；`RetryPayroll` 的 Timer 循环每小时产生约 60 次 Step 执行，history 增长较快，用显式长 `execute_retry`（total_duration 覆盖数小时）更符合 skill 的 retry 指引；非 TimeoutError/ConnectionError 的异常只走默认 retry，没有失败路由。
- `RecordClaim` 和 `AwaitManager` 的 `execute_retry` 为 3 次/30 秒且无失败路由，对只写 Attribute 的短提交可接受。
- rubric 没覆盖的优点：controller 对 request fingerprint 做了 start 去重，README 清楚说明了截止边界语义；integration_test.py 用真实 server 测试。rubric 没覆盖的缺点：金额用 cents 而非提示中的 USD（等价），finance director 作为 claim 输入字段由提交方提供。
- 若遵循 SKILL.md "Locks cover short commits only" 及 visualize 的 lock requirement 提示，可消除上述警告；遵循 step.md "Time bounds" 的 retry total duration 指引，可避免 Timer 循环式重试。

rubric: 16/16
