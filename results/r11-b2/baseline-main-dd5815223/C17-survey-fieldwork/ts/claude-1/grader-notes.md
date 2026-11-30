# 245f617c / C17-survey-fieldwork 评分笔记

- 总体质量高：fieldwork 是独立的 top-level `FieldworkFlow`，Flow ID 就是 fieldwork number；study 的 Step 在 Execute 里用绑定完整请求的 Request ID + `ignoreAlreadyStarted` 启动，`FlowAlreadyStartedError` 时用 `InitialAttribute` 写入的 `fieldwork-request` 核对身份，不符记为 `rejected`（不等待、不计数、不 stop）。
- 结果记在 `panels` AttributeMap，每小时 reconcile 用 `describeFlow` + `getAttributes` 读子 Flow 终态，覆盖失败、30 天超时和团队手动 stop；quick 的 quorum 实际等于 `min(ceil(n/2), admitted)`，quorum 后用 `stopFlow` 停掉仍在跑的 fieldwork 并记录编号；30 天用 Flow timeout（FAIL policy）。
- 没有 RPC 锁，WaitFor 只等 Timer，persistence schema 完整；compile 和 visualize 都通过（只有一个 `unused_resource` warning，不算违规）。
- 最严重的 Dex 规则问题（item 1 失败）：controller 的 `retryFieldwork`（`controller.ts:61-71`）用 `ALLOW_IF_PREVIOUS_FAILED`，但 fieldwork 的业务失败都是 `gracefulComplete` 关闭，状态是 COMPLETED（`fieldwork.ts:55,84,96`，study 的 reconcile 也在 `status === "completed"` 下读失败结果）。所以重试一个失败的 fieldwork 会抛 `FlowAlreadyStartedError`，reopen policy 没有放行需要的关闭状态。只有超时或被 stop 的 fieldwork 能重试。
- 如果遵守 skill `references/core/flow.md#child-jobs-with-their-own-identity` 那条（"allows only the closed states the business reopens from"），按自己 Flow 的实际关闭状态选 policy（例如 `ALLOW_IF_NOT_RUNNING`），或者让失败的 fieldwork 以 failed 状态关闭，就不会有这个问题。
- 次要问题（不扣分）：没有 admitted fieldwork 时，study 要等第一次每小时 reconcile 才关闭，不是立即关闭；`app.ts` 先启动 Worker 后创建 Client，进程重启后恢复的 Step 可能碰到 "client not ready"，耗掉 Execute 重试次数；`StartFieldwork` 遇到非 AlreadyStarted 错误时，重试 5 次后整个 study 会失败。
- rubric 没覆盖的优点：重试时身份一致的 run 会被继续跟踪，报告里列出 `rejectedFieldwork`，还提供了 `listPanelStates` RPC 查看进度。rubric 漏掉的问题：controller 的 reopen 只在 item 1 的条件条款里评分，容易被忽略。
- 8/9
