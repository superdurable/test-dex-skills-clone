# 04d644ce / C18-translation-accounts 评分笔记

- 总体质量较高：三个 Flow（SubmissionFlow、AccountFlow、TranslationFlow）职责清楚，账户准入、派发、释放、关闭共用一把 `INTAKE_LOCK`，25 并发与 500 等待上限都在锁内原子判断；翻译是 top-level Flow（T-number，DISALLOW），按 skill 的 Must 用 Timer + `describe_flow` 对账；vendor `idempotency_key` 取自文档，services log 无重复应用。
- 设计与参考不同但等价：账户 run 永不结束，关闭后进入 `closed` 状态、无活动 Step，等待文档留在 Attribute 中，新文档通过 RPC `next_steps` 重开；skill 明确说长生命周期 run 无需关闭重启，因此第 4、7 项按等价替代通过。
- 最严重的 Dex 规则问题：`CallVendor` 的失败路由 `RetryVendor` -> `CallVendor` 是无上限循环（translation_flow.py:65,98-103），没有轮数上限或 Flow timeout，vendor 持续 5xx 时永远占住账户槽位；且该循环不检查 `stop_requested`，运营的 stop RPC 无法停下它。按 skill `references/core/timer.md` 的检查项（Timer 循环要用轮数上限、Flow timeout 或 watchdog 界定）和第 10 项“重试预算有界”即可避免。
- rubric 未覆盖的问题：`CheckTranslation` 每 3 秒轮询一次，一次翻译最长 6 小时，每槽位上千次 Step 执行，history 窗口很快被轮询占满；skill 推荐的 child-report RPC + 较长对账间隔更合适。
- rubric 未覆盖：被拒的旧提交（关闭前提交）在 closed 账户上每 5 秒无退避地永久循环，直到有新文档重开；`close_requested_at` 用 Worker 时钟 `datetime.now()`，而 `submitted_at` 来自 Server 的 `started_at`，跨机器时钟偏差可能误判是否可重开。
- rubric 未覆盖：账户 Flow 用 `IdReusePolicy.DISALLOW` 启动，若被 StopFlow 或失败关闭则永远无法重开，提交会一直返回 unavailable 循环。
- 好的地方（未计分）：controller 提供 translation 查看、stop、retry（同一 translation number 递增 attempt），offer RPC 按业务 ID 去重，RPC request ID 每轮不同，与 skill back-pressure 要求一致；CallVendor 有 `asyncio.timeout`，取消可传递。
- 9/10
