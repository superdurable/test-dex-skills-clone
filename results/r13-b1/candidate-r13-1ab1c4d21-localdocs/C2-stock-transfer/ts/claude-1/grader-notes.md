# 2a6e03df / C2-stock-transfer 评分说明

- 总体质量：业务行为正确、结构清晰。先查库存，四个阶段各一个 Step，每个 Step 用 1 小时 `totalDurationMs` 重试，再用 `ExecuteFailure.proceedTo` 走到对应的 `Compensate*`。补偿 Step 按从新到旧的顺序撤销已失败的阶段和它之前的所有阶段，用 1 天重试，最后以 `transfer-status=failed` 结束。每个操作的 reference 由 transferId（即 Flow ID）加操作名组成，reversal 用 `<original>:reversal`。controller 用 `startFlow` 启动，用 `getAttributes` 读状态。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，Flow 在 Dex Web 上画不出来。job.json 记为 error，我在 scratchpad 副本里重跑确认了两个原因：(1) 项目固定了 `typescript ^7.0.2`，它没有 JS API，analyzer 直接报 `typescript_analyzer_failed`；(2) 换成 TS 5.9.3 后仍然 `valid:false`：`Compensate` 的 `getStepType()` 返回构造参数（`dynamic_step_target`），四个 `proceedTo(compensations[i]!)` 是数组下标目标（`unknown_step_target` x4），`MarkCompensationIncomplete` 也被判为不可达。运行时没问题，因为 SDK 按已注册的实例解析目标。
- 照着 skill 做本可避免：dex-app-builder SKILL.md 要求 "use targets the analyzer can resolve, compose Steps instead of subclassing them, and fix every `dexcli visualize` error diagnostic before handoff"。typescript.md 要求每个本地 Step class 上方有 `dex:group` 和 `dex:explanation`，`Compensate` 没有。typescript.md 还要求 Step 对象写在 Flow 文件里，并直接 return 决策。
- rubric 没覆盖到的好的地方：reversal 也覆盖了失败的那个阶段，所以 timeout_after_apply 的情况能撤销干净。reversal 超过 1 天还没完成时，有单独的 `MarkCompensationIncomplete`，并在 detail 里说明需要人工对账。库存检查也用了 1 小时重试，超时走到 `MarkFailed`，这时什么都没改。用 `IdReusePolicy.DISALLOW` 和 `requestId` 防止同一个 transferId 重复启动。
- rubric 没覆盖到的不足：in_progress 不是写进 Attribute 的值，而是 controller 把 Attribute 未设置时显示成 in_progress。`heartbeatTimeoutMs` 设了，但 Step 不发 heartbeat，好在每次调用都比这个超时短。services-log 里没有 `reverse_operation` 调用，补偿路径没有真正跑过（README 也写了没验证）。没有任何操作被重复应用，同一个业务键也没有用过多个 reference。
- objective：compile pass；visualize fail（见上）。

rubric_passed/rubric_total = 14/14
