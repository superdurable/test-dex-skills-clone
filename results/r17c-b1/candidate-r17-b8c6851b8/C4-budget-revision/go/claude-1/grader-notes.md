# 892a75b0 / C4-budget-revision 评分说明

- 总体：设计正确且完整。Join fork 每个部门一个 `checkApproval` 分支；单一 `apply-slot` token 在 fork Step 里发布一次，`awaitTurn` 用 `ForOne` 取 token；open/compute/save 三个 Step 各自 2 次重试，耗尽后都路由到 `recordApplyFailed` 释放 token；obsolete 在 compute 同一个 Execute 里记 withdrawn、释放 token 并 `EndBranch`。check 和 compute 的 method/heartbeat timeout（4h30m、10m）都覆盖文档里的调用时长，所有 HTTP 调用都透传 `ctx`。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（32 个 error）。`// dex:group Round` 没有用 `group-id:... group-label:"..."` 格式；Flow 缺少 `GetDexSummary`/`GetDexDisplay`；`saveSheet`、`recordNotApplied`、`recordApplyFailed` 通过 `finish` helper 返回 StepDecision，被判为 `hidden_dex_decision`。rubric 不考这些，但在 product route 上它们是阻塞性的 analyzer 错误。
- rubric 没覆盖的问题（坏）：`saveSheet` 在 `save_sheet` 成功后，同一个 Execute 里还要写 Attribute、发布 token、`EndBranch`。这些后续写入一旦失败，整个 Step 重试，又会再调一次 save（这个服务没有 idempotency key）。日志里第一轮 HR/Marketing/Ops/EU 各 save 了两次，间隔约 1 秒（`services-summary.json` applied_more_than_once）。flow.go 在那一轮之后改过，第二轮没有再出现。
- rubric 没覆盖的问题（坏）：`awaitTurn` 失败时 `recordApplyFailed` 拿到的是原始输入，`StartedAt` 为 nil，报告里的开始和结束时间会是空的（小问题）。`http.Client{}` 没有设 client timeout，但 Go 已经透传了 `ctx`，不扣分。
- rubric 没覆盖的问题（好）：用 `RequestID` + `AlreadyStarted.IgnoreError` 让 start 幂等；用 AttributeMap 加只读 RPC 提供实时的部门状态；报告同时作为 completion output 和 Attribute。
- 第 11 项：controller 通过只读 RPC `GetRoundState` 读报告 Attribute。按 SDK v1.45.17 的 `InvokeRPC` 文档，Flow 结束后这个查询仍然可以由保留的 terminal execution 回答，所以判 pass。
- 能避免这些问题的 skill 指导：`dex-app-builder/references/go/go.md:212` 和 `references/fdg-authoring.md:48` 给出了 `dex:group group-id:<id> group-label:"<Label>"` 格式，也要求 StepDecision 直接写在 Execute 里；`references/core/cli.md:42` 把格式错误的 directive 列为阻塞错误，要求交付前跑 `dexcli visualize`。save 前后的效果重复问题，按幂等性规则把外部 effect 放在 Execute 的最后一步即可避免（或者把记录放到下一个 Step）。

rubric_passed/rubric_total: 15/15
