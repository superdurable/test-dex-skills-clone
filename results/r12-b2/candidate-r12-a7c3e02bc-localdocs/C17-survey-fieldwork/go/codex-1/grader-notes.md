# C17 485949d8 评分说明

- 总体质量：设计主体正确。fieldwork 是 top-level `FieldworkFlow`，Flow ID 就是 fieldwork number；Request ID 绑定完整请求；用持久化的 `fieldwork-request` 做身份核对；有 30 天 Flow timeout；有 report RPC 到 Channel 再加 reconcile Timer；quick 达到 quorum 后用 `StopFlow` 停掉剩余 fieldwork，并等全部 stop 结果后才出报告。全程没有用 lock，也就没有 lock 规则问题。编译和 `dexcli visualize` 都通过。
- 最严重的 Dex 规则问题：`inspectPanel`（`survey/study.go:262-263`）发现 latest run 不是 claim 的那个 run 时直接返回 error。fieldwork 团队在自己的系统里随时可以停掉再重启同一个 number。如果这发生在 study 记录结果之前，`collectPanelOutcomes` 每次 reconcile 都会报错，study 永远关不了；`stopPanel` 也会卡住，剩余 fieldwork 一直在付钱给受访者。controller 在报告出来之前拦住 retry（`controller.go:218-225`），但团队自己的系统不受这个限制。按 rubric 只在 item 4 扣一次。
- 第二个问题：只要有一个 rejected admission，study 就跳过等待，停掉所有已准入的 fieldwork 并 `ForceFail`（`study.go:188-189`、`386-387`）。full study 因此不会等每个已准入的 fieldwork 结束（item 4）；quick study 会在 0 个结束时关闭，而不是在 `min(ceil(n/2), admitted)` 个结束时关闭（item 5）。
- 对应的 skill 指引：
  - `flow.md` 的 "Child jobs with their own identity" reconcile 第 1 步写明：latest run ID 不是 claim 的那个时，交给业务策略处理（例如记为 "unavailable"），不要返回 error 让 Step 无限重试。照做就能避免 item 4 的失败。
  - `SKILL.md:313` 和 `flow.md` 写明：rejected admission 只列出，不等待、不计数、不停止，其他 fieldwork 照常推进；不要因为它中止整个 study。照做就能避免 item 5 的失败。
- rubric 没覆盖的地方：
  - 好的方面：report 带 run ID，study 只接受 claim 的 run 发来的 report（`study.go:233`）。stop 之后会重新读状态，区分已结束和已停止。
  - 不足一：child 在完成之前就上报，study 收到 report 就把它算作 ended（`study.go:233-234`），而不是确认 child 已经 terminal。
  - 不足二：两个 Flow 在构造之后才互相连接（`controller.go:45` 设置 `study.fieldwork`），违反仓库的 constructor injection 习惯（不计分）。
  - 不足三：`AnyOf` 里 Timer 和 Channel 同时就绪时，Timer 分支会忽略已消费的 notice；靠下一轮 reconcile 兜底，不会卡住。
- rubric_passed/rubric_total: 7/9
