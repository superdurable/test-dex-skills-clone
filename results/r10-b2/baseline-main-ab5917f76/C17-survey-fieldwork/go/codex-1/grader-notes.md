# 4982fb1e / C17-survey-fieldwork 评分笔记

- 整体质量高：`FieldworkFlow` 是独立 top-level Flow，Flow ID 即 fieldwork number；study 在 Step Execute 里分批启动，Request ID 绑定完整 record，`IgnoreError` + `IDReuseDisallow`，身份不符记为 `Rejected`，不计入 quorum。
- 结果通过 report RPC -> Channel 加 15 分钟 reconcile（`DescribeFlow` + `GetAttributes`）持久记录在 `panelJobs` AttributeMap，覆盖 failed、timeout、团队 `StopFlow` 等不回报的终态。
- 30 天用 Flow timeout（`TimeoutFail`），quick study 达到 quorum 后用检查 run ID 的 stop RPC 停掉剩余 fieldwork，并等所有结果到齐再发布 report。
- 未发现 Dex 规则违规：没有声明任何 lock，所有 WaitFor 只构造 Timer/Channel 条件，schema 完整。
- rubric 没覆盖的问题（不扣分）：
  - 零 admitted 或 launch 时已全部结束的情况，study 要等第一次 reconcile Timer（最长 15 分钟）才关闭，而不是立即关闭（`process/study.go:212`）；这种情况在本设计里几乎不会出现。
  - `observePanel` 在 claimed run 被非 `RetryFieldwork` 路径替换且没有带上 `FirstOutcome` 时返回错误（`process/study.go:441-442`），errgroup 会让整个 reconcile 一直失败、study 卡住；应改为忽略该 run 或记为结束。
  - `ConfirmPanelEnds` 每 2 秒 reconcile 一次直到所有子 Flow 关闭，子 Flow 停得慢时会增加 history。
  - stopped fieldwork numbers 由子 Flow outcome 的 reason 间接推出，而不是 stop Step 直接记录；效果等价且持久。
- 加分点：`RetryFieldwork` 把首个 run 的 outcome 带到新 run 的 `fieldworkDetails`，study 在 run 变更后仍能拿到它所 claim 的 run 的结果。
- 若遵循 skills 中 child jobs with their own identity 的 reconcile 指引（对不认识的 run 不报错而是跳过），可避免上面的卡死边界。

9/9
