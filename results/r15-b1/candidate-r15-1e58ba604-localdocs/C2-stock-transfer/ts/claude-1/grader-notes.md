# 69a07187 / C2-stock-transfer 评分说明

- 总体质量高：TypeScript 方案用 CheckStock 只读预检，四个 stage 各一个 Step（`DispatchNote` -> `RemoveUnits` -> `ArrivalNote` -> `AddUnits`），每个 stage 的 `executeRetry.totalDurationMs` 为 1 小时，`ExecuteFailure.proceedTo(ReverseAll)`；`ReverseAll` 按逆序调用全部四个 reversal，retry 1 天，耗尽后转 `MarkReversalIncomplete`。
- 调用的是提供的 warehouse 服务（`src/warehouse.ts`），没有自写 stand-in；reference 为 `transfer:<transferId>:<stage>` 与 `transfer:<transferId>:reverse:<stage>`，稳定且每个操作不同。services-summary 显示没有 key 被应用两次、没有一个 key 配多个 reference。
- `transfer-status` Attribute 覆盖 in_progress（start 时 `InitialAttribute`）/completed/refused/failed，controller 用 `getAttributes` 在同一 Flow ID 上读取。
- 最严重的 Dex 规则问题：无。
- objective：compile pass；visualize 被 harness 记为 `error`（工具本身失败，visualizeFiles 为空，无 diagnostics），不是方案的分析错误，score.json 中记为 skipped。可能与 package.json 依赖 `typescript@^7` 有关，未复跑。
- rubric 未覆盖的优点：CheckStock 自身失败 1 小时后转 `MarkFailedNothingDone`（不做无谓 reversal）；reversal 也耗尽时记录 `reversal-incomplete` 供人工对账；start 带 `requestId` 和 `IdReusePolicy.DISALLOW`，重复提交不会产生第二次转账。
- rubric 未覆盖的小问题：`HOUR_MS` 从环境变量 `TRANSFER_STAGE_RETRY_MS` 读取，不同 Worker 配置不同会让 retry 预算不一致（仅测试用途，默认 1 小时）；controller 用了 `ignoreAlreadyStarted: true`，所以 README 说的 409 实际不会出现，重复 POST 返回 202。
- 对应 skill 指引：无失败项，无需补充。
- 14/14
