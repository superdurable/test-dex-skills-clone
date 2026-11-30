# 8b81de7a / C10-visa-filing 评分说明

- 整体质量高：采用 WaitFor Timer 轮询形态（`PollSecurityCheck` -> `RecordCheckStatus`），3 天看门狗是独立的 `WatchCheckDeadline` 持久 Timer，结果提交时用 `withCancelingSteps` 取消；14 天用 Flow timeout + HANDLER，handler 记录 `expired` 后转到 `WithdrawCase` 和 `NotifyTraveler`。
- 提交 reference 为 `context.flowId`（日志确认每个申请只有一个 reference，无重复 applied）；`WithdrawCase` 与 `SubmitApplication` 共享 Step 专用的 `consulate-case` lock，能等在途提交落定后再撤回，设计细致。
- 未发现严重的 Dex 规则违规。RPC 用到的 `stateLock` 只由不做 I/O 的短 Step 持有；轮询 Step 无 lock，调用同时有 `cancellationSignal` 和 8s 客户端超时。
- 小问题：`WatchCheckDeadline.waitFor` 用 Worker 的 `Date.now()` 计算剩余时长（截止时间本身来自 `firstAttemptAt` 并存在 Attribute 中，偏差很小，不判失败）；`check overdue` 之后仍继续轮询，迟到的 approved 会覆盖为 `awaiting pickup`，这是对业务的一种合理解释，rubric 未规定。
- 小问题：`selectPickup` RPC 直接把状态设为 `completed`，早于 `AwaitPickup` 真正完成；通知服务不认 `Idempotency-Key`，recovery 重复执行可能重复通知（参考答案同样接受）。
- rubric 未覆盖：60s Timer 轮询在最长 14 天内会产生约两万次 Step 执行，history 增长明显，心跳形态更省；rubric 对此不计分。
- 客观检查：compile pass；visualize 在 job.json 中为 `error`，复跑显示 `typescript_analyzer_failed`（工作区缺 `node_modules/typescript`），属环境问题，记为 skipped。
- 无失败项，无需对应的 skill 指引。

11/11
