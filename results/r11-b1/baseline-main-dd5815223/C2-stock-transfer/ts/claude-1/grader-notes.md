# c33b6eaf / C2-stock-transfer 评分笔记

- 整体质量高：四个阶段各自一个 Step（顺序正确），每个阶段 `executeRetry.totalDurationMs` 为 1 小时，并用 `ExecuteFailure.proceedTo` 进入反向链；反向链从失败阶段本身开始（应对"超时但已生效"），按逆序逐个撤销，每个撤销 Step 重试 1 天，最后 `MarkTransferFailed` 写 `failed` 并 `gracefulComplete`。
- 幂等引用为 `${flowId}:<operation>` 与 `${original}:reversal`，跨重试和 Worker 重启稳定、每个操作不同；`reverse` 的 fake 约定"原引用未生效时为 no-op"，与参考设计一致。
- `transfer-status` Attribute 区分 in_progress/completed/refused/failed，已声明在 persistence schema；controller 用 `getAttributes` 读取，用 `requestId`（请求内容 hash）+ `ignoreAlreadyStarted` 让重复启动幂等，属于加分项。
- 最严重的 Dex 规则问题：无。Step 代码不用时钟或随机数，外部调用只在 execute 中，无 WaitFor。
- rubric 没覆盖的设计弱点：(1) 任一撤销 Step 1 天后耗尽即进入 `AbandonReversal`，剩余撤销不再尝试，只标记"需人工处理"；更稳妥的是继续尝试其余撤销再标记失败。(2) 每个撤销 Step 各自 1 天预算，整条反向链最长可达约 4 天，"反向重试最多 1 天"按单步理解（rubric 接受拆分方案）。
- 其他小点：`CheckStock` 1 小时仍失败时进入 `MarkTransferFailed`，状态为 failed 而非 refused，可接受；第一个 Step 提交前 controller 把未设置的状态默认为 in_progress，合理。
- 本次无失败项，不需要额外 skill 指引。

rubric_passed/rubric_total: 14/14
