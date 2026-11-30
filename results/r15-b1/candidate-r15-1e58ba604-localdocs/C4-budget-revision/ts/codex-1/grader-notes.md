# 6c83aaf8 / C4-budget-revision 评分笔记

- 整体质量高。并发审批用 `goToMany`。临界区用单消费者链（`TakeApprovalResult`→`OpenDraft`→`ComputeFigures`→`SaveSheet`→`RecordOutcome`→回到 `TakeApprovalResult`）实现，没用 token Channel。这仍然是正确的互斥设计：同时只有一个线程进入 open..save，持久性和无竞争的保证跟 token 方案相同。三个阶段各自是一个 Step，`maximumAttempts: 2`，每个都有 `ExecuteFailure.proceedTo` 失败路由。obsolete 记为 withdrawn，并跳过 save。
- 最严重的 Dex 规则问题：`src/registry.ts:5` 的 Flow ID 是常量 `regional-budget-round`，所有季度共用，再配合 `ALLOW_IF_NOT_RUNNING`。这违反了 "The Flow ID is the business identity"（dex-app-builder/SKILL.md:207）。某个季度的 round 结束后再 start 同一季度，会开出第二个 round，调整被重复应用。README 也承认去重只在 "latest run" 期间有效。
- 时间预算正确：审批 Step 的 method 和 heartbeat 超时都是 4h30s，compute 是 5m30s，重试有界。`fetch` 传入了 `context.cancellationSignal`，另外还有 `AbortSignal.timeout` 作为客户端超时。
- 额外的优点（rubric 没覆盖）：用 heartbeat 值给成功的服务响应做 checkpoint，重试时复用，不重复执行副作用。请求带稳定的 Idempotency-Key。空列表直接完成。
- 风险点（rubric 没覆盖）：`services.ts` 在服务调用成功后才校验响应，比如 save 的 `status !== "saved"` 会抛错。这种情况会让已经生效的 save 被重试。services-log 里早期那次运行（57404）有 3 个部门 save 被应用了两次，看起来是旧代码把字符串 `sheet_version` 当成错误导致的重试。最终代码已经兼容字符串，58072 那次运行没有重复。
- controller 不等待 run 结束：`report` 在 run 未完成时直接报错，只能靠 `state` 轮询。rubric 允许读 Attribute，所以判通过。
- 客观检查：compile 通过。harness 的 visualize 结果是 error。我在 scratchpad 里重跑，失败原因是 `typescript_analyzer_failed`：workspace 里没有 node_modules，属于环境问题。agent 自己生成的 `.local/definitions/RegionalBudgetRound.json` 是 `valid: true`，没有诊断，所以记为 skipped。
- 怎么避免失败项：遵循 dex-app-builder/SKILL.md:207 和 :224-227 关于 Flow ID 是业务标识、StartFlow 去重的规则，把 Flow ID 从季度（和区域）派生，并用 Disallow reuse，就能拿到第 10 项。

14/15
