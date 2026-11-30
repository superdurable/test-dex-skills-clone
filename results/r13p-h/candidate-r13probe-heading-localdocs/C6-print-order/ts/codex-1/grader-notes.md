# 8cb83dc5 C6-print-order 评分说明

- 整体质量高：Join `fork`/`endBranch`/`forAllBranches` 结构正确，每张照片一个分支，分支输入只有自己的照片；render 调用在 Execute，1 小时 retry、5m10s 的 method 与 heartbeat timeout、传入 `context.cancellationSignal`，并有 `ExecuteFailure.proceedTo(RecordRenderFailure)` 失败路由。
- 最严重的 Dex 规则问题（item 10）：`RenderPhoto.execute` 用 `Date.now()` 与 `context.firstAttemptAt + 1h` 比较，`AbortSignal.timeout(remainingMs)` 会在接近截止时切断正在运行的 render；render 成功后若 `Date.now() >= cutoff`，丢弃成功结果改走 `RecordRenderFailure`。这既截断运行中的 attempt，又把 retry 预算允许的成功记为失败。
- 开头的 `remainingMs <= 0` 守卫只阻止新 attempt、锚定 Dex 时间 `firstAttemptAt`，属于结果等价，单独不判失败。
- 正确做法：retry 预算只交给 Step retry policy 的 `totalDurationMs` 加失败路由（skill 的 retry budget / 确定性规则），不在 Execute 里自己用时钟计算截止。
- objective：compile pass；visualize 原结果为 error，复跑发现是 workspace 没有 `node_modules/typescript`（`typescript_analyzer_failed`），属环境问题，记为 skipped。
- rubric 未覆盖的好点：controller 用 `requestId` + `ignoreAlreadyStarted` 去重提交，初始 Attribute 设为 rendering；有失败照片时设置 failed 状态并 `forceFail`，给员工可读的失败原因。
- rubric 未覆盖的问题：render 请求带的 `Idempotency-Key` 是 `${runId}:render:${position}`，服务的 key_fields 是 order_number+photo_id；services-summary 显示 `verify-retry-b8ec9484/left` 被 apply 两次（服务本身不去重，非本解答可控，不扣分）。
- Flow ID 用 sha256(order_number) 派生，可接受，但员工无法从 Flow ID 直接看出订单号。

10/11
