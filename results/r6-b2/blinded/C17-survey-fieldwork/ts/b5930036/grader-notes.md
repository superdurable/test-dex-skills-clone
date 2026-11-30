# b5930036 C17-survey-fieldwork 评分说明

- 总体质量：高。采用 skill `flow.md`「Child jobs with their own identity」的顶层子 Flow 设计：`LaunchFieldwork` 用稳定的 `childId` + 绑定完整输入的 `requestId` + `DISALLOW` + `ignoreAlreadyStarted` 启动每个 `FieldworkFlow`，子 Flow 通过 `recordPanelOutcome` RPC（`requestId = report:<id>`）写入 Channel，study 去重计数；quick 到达 `ceil(n/2)` 后 `CloseStudy` 逐个 `stopFlow`，用 `readOutcome` 处理停止与完成的竞态，然后才写报告。30 天 Flow timeout 配合 `handleTimeout` 上报；团队停止 fieldwork 走子 Flow 自己的 `stopFieldwork` RPC 以保证上报（对应 skill「give it a stop RPC that ends it through its own Steps」）。
- 交付代码里没有能走到的 Dex 规则违规：经 controller 停止、30 天超时、固定结果的 panel 调用都会把结果回报给 study。
- 最大的健壮性缺口（交付范围外）：绕开 controller、直接对 fieldwork 编号调用 Dex `StopFlow` 或 terminate，或者换成真实 service 后 `CountResponses` 或 `ReportFieldwork` 重试耗尽而失败时，子 Flow 不会回报。study 既没有 reconcile Timer，也没有 Flow timeout，full study 会一直等待。README 承认了这一点。`flow.md:117` 建议加 recovery Step 上报，或者保留 parent 的 reconcile Timer。
- 次要问题：study 的 Flow ID 直接用 `studyNumber`，和 `fieldwork-...` 共用 ID 空间；`recordPanelOutcome` 不校验 fieldworkNumber 是否属于本 study；`CollectFieldwork` 每次把整个 `ended` 列表放进 Step 输入，500 个 panel 时历史体积约为 O(n^2)；`handleTimeout` 用 `goTo`，不会取消仍在运行的 `CountResponses`，真实的长时 fieldwork 会超过 30 天继续运行；`CloseStudy` 串行最多 250 次 stop 加读取，却没有设置 `executeMethodTimeoutMs`。
- rubric 遗漏的地方：没有检查顶层子 Flow 方案下，子 Flow 终态失败或被带外 StopFlow 后 parent 能否得知（SubFlow 方案天然覆盖这一点）；也没有奖励 stop RPC 上报、超时上报这类好的做法。
- objective：compile 通过；visualize 记为 fail，原因是 `src/flows.ts` 定义了两个 Flow（`multiple_flows`），harness 没有传 `--flow`。这是检查方式的限制，不是设计缺陷；solution 的 `npm run check` 已经按 Flow 分别做了 visualize。
- 本可避免的问题：遵循 `flow.md`「keep the parent's reconcile Timer so it reads the child's terminal state」，在 `CollectFieldwork` 等待时加 `Timer`，并用 DescribeFlow 读子 Flow 终态，就能补上上面的健壮性缺口。

rubric_passed/rubric_total: 9/9
