# bc027953 / C17-survey-fieldwork 评分说明

- 整体质量高：FieldworkFlow 是独立的顶层 Flow，Flow ID 就是 fieldwork number；study 用稳定的 requestId + `ignoreAlreadyStarted` 启动，被拒绝时按持久化的 `fieldworkDetails` 比对业务身份，只认领匹配的 run，不匹配的记为 not admitted（单独的状态，不算 ended 或 failed）。
- 30 天用 Flow timeout + `handleTimeout`（它会顺带 stop panel），没有用 Timer Step；panel 的 start reference 是 `<fieldwork number>:<runId>`，Step 重试时保持不变。
- 对账：study 用 durable Timer 定期经 Client `describeFlow` + `getAttributes` 读子 Flow 的终态，所以团队直接 StopFlow 也会被记成已结束；quick 的法定数是 `min(ceil(n/2), admitted)`，每个 panel 只计一次。
- quick 停止：先经 stop RPC 写 Channel，子 Flow 在 Execute 里调 panel stop，再读状态；所有 panel 调用都放在 Execute，WaitFor 里只有 Timer/Channel。
- 没有发现严重的 Dex 规则违反。
- 小问题（未扣分）：panel 报失败时子 Flow 用 `forceComplete("failed")` 结束而不是让 Flow 失败，失败信息只在 `fieldworkOutcome` Attribute 里，团队从 Flow 状态上看到的是 completed；完成输出是状态字符串，response count 也只在 Attribute 里。
- 小问题：`AdmitPanels` 和 `MonitorFieldwork` 设了 `heartbeatTimeoutMs`，但从不发 heartbeat；500 个 panel 时一次 Execute 要读几百次，接近这个上限。`readFieldwork` 每次都要两次 Client 调用，study 每 2 分钟对所有未结束的子 Flow 轮询一遍，规模大时开销偏高。
- 被新 run 替换的 fieldwork 记为 failed（"replaced by a newer run"），属于 run 绑定的业务选择，不评分。
- rubric 没覆盖的地方：Client 用 constructor 注入的 `() => Client` provider 传入（符合 skill `go.md` 推荐的写法）；objective 的 visualize 在 job.json 中为 "error"（visualizeFiles 为空），这里记作 fail，不影响 rubric。
- 没有失败项，无需引用 skill 指导。

rubric_passed/rubric_total: 9/9
