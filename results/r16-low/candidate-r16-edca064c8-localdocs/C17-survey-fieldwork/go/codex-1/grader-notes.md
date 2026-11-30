# e06f3234 / C17-survey-fieldwork 评分笔记

- 整体质量高：三层 Flow 设计。`FieldworkNumberFlow` 按 fieldwork number 建 Flow ID，串行化 reservation 并保存每个逻辑 start 的 receipt。`FieldworkFlow` 用 per-attempt Flow ID 跑 panel 作业。`StudyFlow` fan-out admission，并对每个 attempt 做 reconcile 轮询。compile 和 visualize 都通过，还做了 500 panel 和 Worker 替换的验证。
- admission 先读当前 attempt 的终态，再在加锁的 `Reserve` RPC 里用 `ObservedID` 做乐观并发检查（`refresh` 后重试）。只有 request 完全一致才 join，否则记为 `not_admitted`，之后既不跟踪、也不停止、也不计入 quorum。
- 最严重的 Dex 规则问题：30 天 Flow timeout 用 Handler policy，`HandleTimeout` 只发一条 stop 消息就 `DeadEnd`（fieldwork.go:100-107），run 要靠 Worker 加上 panel stop 成功才能结束。panel 一直不可用时 `retryPanelStop` 会无限循环，run 永不关闭。skill 规定「Closing that must begin without any Worker always needs Fail or Cancel」，Handler 只用于 cleanup。rubric 第 3 项只要求设置 Flow timeout，所以不扣分。
- 依赖注入偏差：`Services.Client` 是 exported 可变字段，在 main.go:47 构造之后才赋值。go.md 推荐把 late-bound provider（`func() *dex.Client`）传给 Flow constructor。功能上等价，不扣分。
- rubric 没覆盖、但值得注意：
  - attempt 在第一个小时后每 30 秒轮询一次 panel，study 也对每个 panel 每 30 秒 reconcile 一次。fieldwork 跑几周、一个 study 最多 500 panel，Timer 和 Step 的数量非常大。fieldwork 跑几天到几周，用小时级间隔更合适。
  - `launchFieldwork` 没有 failure route。重试耗尽后 `FieldworkNumberFlow` 会失败，而它用 `IDReuseDisallow`，这个 fieldwork number 就再也不能用了，相关 study 会卡在 admission 重试上。
  - `FieldworkNumberFlow` 永不关闭，receipts 会无限增长。
- 好的地方（rubric 没有加分）：quick study 先确认每个被停 attempt 的终态再出报告；独立的 stop/retry 都按 reference 做幂等。
- 如果遵循 SKILL.md「A Flow that must end by a limit fixed at start gets a Flow timeout」里关于 Handler 只用于 cleanup、需要不依赖 Worker 关闭时用 Fail/Cancel 的说明，可以避开上面的超时风险。如果遵循 go.md 的 late-bound provider 规则，可以避开 DI 偏差。

rubric_passed/rubric_total: 9/9
