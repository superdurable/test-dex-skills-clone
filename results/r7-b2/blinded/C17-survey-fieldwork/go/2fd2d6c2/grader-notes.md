# C17-survey-fieldwork / 2fd2d6c2 评分笔记

- 总体：结构正确且简洁。`FieldworkFlow` 是顶层 Flow，Flow ID 即 fieldwork number（study+panel 的 sha256），由 Step 通过 Client 启动，Request ID 绑定完整请求，30 天 Flow timeout，Timer 对账读取子 Flow 终态，quick 达到 ceil(n/2) 后逐个 `StopFlow` 剩余 fieldwork 再关闭。编译和 visualize 均通过。
- 最严重的 Dex 规则问题：`checkPanels` 用 1 秒 WaitFor Timer + 自 GoTo 轮询，持续到所有 fieldwork 结束（最长 30 天），每轮把整个报告（最多 500 个 panel）放在 Step input 里，并对每个运行中的子 Flow 调 `DescribeFlow`（study.go:114-159）。违反 Polling 规则："几秒或更短的间隔用 heartbeat 形态"、"input 保持小且固定，累计状态放 Attribute"。30 天内可达数百万 Step 执行，历史和服务端负载都失控。rubric 没有覆盖这一点。
- rubric 失败项（item 1）：没有 rejected admission。某个 fieldwork number 已被不同请求占用时，`StartFlow` 返回 `FlowAlreadyStartedError`，startPanel 把它当错误返回（study.go:92-93），重试 4 小时默认预算后整个 study 失败，已启动的其他 fieldwork 继续运行、继续付费。按 skill flow.md "Child jobs with their own identity"：读取已有 run，业务身份（已持久化的 `fieldwork-input`）匹配才跟踪，否则记为 rejected 并继续，就能避免。
- 打分说明：items 4/5 没有因同一缺陷重复扣分。凡是走到 checkPanels 的路径上所有 panel 都已被认领，因此 admitted = n。
- run 隔离（不计分）：对账和 stop 都作用于 fieldwork number 的 latest run，不记录 run ID。fieldwork 团队 retry 后，study 可能读到或停掉替换 run。README 已承认这一点。
- rubric 未覆盖的优点：controller 的 fieldwork-start/retry 复用同一身份派生；stop 时对 not-active/closing 做了 DescribeFlow 对账；报告标出了 stopped 状态和 fieldwork number。
- 其他小问题：fieldwork 用 WaitFor Timer 模拟持续时间（可接受）；`checkPanels` 设了 2 小时 heartbeat timeout，以掩盖单次 Execute 内最多 500 次串行 Client 调用的耗时。

rubric_passed/rubric_total = 8/9
