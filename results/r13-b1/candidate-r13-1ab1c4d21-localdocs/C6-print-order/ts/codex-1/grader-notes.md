# 1df808da / C6-print-order 评分笔记

- 总体质量高：Join `fork` + `goToMany` 每张照片一个分支，`forAllBranches` 等待全部，`endBranch` 每分支只报一次结果；耗尽重试走 `ExecuteFailure.proceedTo(RecordRenderFailure)`，订单以 `forceFail` 结束，失败路线完整。controller 用 sha256(order_number) 派生 Flow ID，读 `orderState` Attribute 给出 rendering/ready/failed 和 packing_summary。
- 客观检查：`tsc` 通过。harness 的 visualize 记为 error（workspace 无 `node_modules`，是环境问题）；我把输出写到 scratchpad，用 `--typescript-compiler` 指向已安装的 typescript 重跑，`valid: true`，只有 warning `start_input_unresolved`，所以记为 pass。
- 最严重的 Dex 规则问题（第 10 项失败）：`RenderPhoto.execute`（`src/print-order.ts:76,82-85`）用 `context.firstAttemptAt + 1h - Date.now()` 算剩余时间，再用 `AbortSignal.timeout(Math.min(remainingMs, 305s))` 中止正在运行的 render。比如第 58 分钟开始、要 4 分钟的 render 会在第 60 分钟被掐断并记成失败，丢掉了重试预算本来允许的成功结果。skill 写明 Dex 只在一次尝试失败后才检查 retry total duration，"never stops a running attempt"。
- 开头的 `remainingMs <= 0` 守卫只在同一个 Dex 时间戳锚定的截止点停止新尝试，结果等价，只记录不扣分。不过它读的是 Worker 本地的 `Date.now()`。
- 第 5 项刚好够：method/heartbeat timeout 310s，只比服务上限 5 分钟多 10s，余量很小；fetch 自带 305s 超时，也传了 cancellation。
- rubric 没覆盖的好做法：失败照片收集成 `failed_photo_ids` 写进 Attribute；用 `requestId` 加 `ignoreAlreadyStarted` 让同一订单重复提交幂等；`executeDurability: "sync"`。
- rubric 没覆盖的问题：render 服务没有幂等 key，Worker 崩溃时可能重复渲染，README 已说明并假设可以接受。services-summary 里 P-0 被 applied 两次，看起来是同一订单里重复的 photo ID，README 说明这是允许的，不扣分。
- 怎样避免这次失败：按 SKILL.md 中 retry total duration 的规则（"Dex checks it only after an attempt fails ... never stops a running attempt"），只靠 `executeRetry.totalDurationMs` 和 failure route 表达"最多试一小时"，不在 Execute 里用时钟去缩短单次调用。
- rubric_passed/rubric_total: 10/11
