# 62884d8d / C14-ambulance-dispatch 评分说明

- 总体质量高：first win（三个 provider Step + `withCancelingSiblingSteps`）、有界重试加 `ExecuteFailure` 到 `LookupGaveUp`（`DeadEnd`）、五个 station Step 发布到共享 Channel、`AwaitCrews` 用 `forN(2)` 加 `withCancelingSteps(CrewRequest)` 撤回其余请求，dispatch 用稳定 reference，所有调用都传 `cancellationSignal`。
- services-log 佐证：落选的 lookup 和多余的 crew request 都是 `aborted_by_client`；`timeout_after_apply` 后的重试被服务以 `duplicate` 丢弃，没有重复 apply。
- 最严重的 Dex 规则问题（rubric 未计分）：`dexcli visualize` 结果为 error。Step type 用模板字符串 `Lookup-${provider}`，取消目标是运行时算出的 `lookupRefs` 数组（src/incident-flow.ts:52-53,72,85），analyzer 无法解析。skill `dex-app-builder/SKILL.md` 要求"use targets the analyzer can resolve"并在交付前修复所有 visualize error；用一个 `LocateAddress` Step type 加三次 `GoToMany`（reference 的做法）即可避免。
- 等待两个分支结果用的是 Channel 计数而不是 Join `forBranches(round, 2)`；SDK 文档（Channel 注释）推荐对并行分支结果用 Join。rubric 第 4 项接受 Channel 方案，所以不扣分，但偏离了 skill 的 Partial join 模式。
- 三个 provider 全部失败时 `LookupGaveUp` 调 `forceFail`，属于 prompt 未规定的行为，不计分；`dispatched` 里记录了失败的 dispatch（`failed` 字段），设计合理。
- 晚到的第三个 station 答复（inc2 的 station-12 已 applied）被忽略，rubric 明确不计分。
- rubric 没覆盖：`AwaitDispatched` 再用一个 Channel 等全部 dispatch 结束才完成 Flow，属额外但正确的收尾；station ID 来自 `/stations/nearest`，不是写死的列表。
- 每次调用都在 `AbortSignal.timeout` 之外再设一个 client timeout（略长于文档时长，且短于 Step 超时），属于好做法。

rubric_passed/rubric_total: 10/10
