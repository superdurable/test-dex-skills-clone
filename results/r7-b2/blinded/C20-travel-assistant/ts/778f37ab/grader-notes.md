# C20 travel assistant / 778f37ab 评分说明

- 整体：基于已发布的 `@superdurable/dex-agents@0.6.17`（`createAgentSessionFlow` + `BuiltinLoopAgentRunner`），pin 的 `@superdurable/dex@1.45.8` 与该版本 peer 依赖一致，typecheck 通过。代码很紧凑，选项配置正确：book/cancel 用 `non_idempotent_write` + 审批，search/policy 用 `read`，压缩开启且 `retainedMessageLimit: null` 保留全部历史。
- 历史分页按 README 的方法读 `agentMessageIndex` 再按 key 读单个 chunk 或 window 实例，没有用会加载全部 chunk 的 `list_agent_messages`/`get_agent_snapshot`，并处理了 rollover 竞态（重试）。
- 预订引用直接用 `ctx.idempotencyKey`（含 flowId，跨员工唯一），单次尝试，超时后由库记录 `outcome_unknown`。
- Stop 用 `cancelTurn`，卡类工具是普通 function tool（单次尝试 Step，不是 tool task），已开始的预订会跑完。
- 最严重的问题（第 8 项失败）：为避免 snapshot 加载全部 chunk，controller 完全不调用 `getAgentSnapshot`，`state()` 只读几个 Attribute，导致 reload 时无法显示排队中的消息（0.6.17 只有 `AgentSnapshot.queuedMessages` 暴露它们）。取舍有道理，但应另提供一个只取排队消息/活动 turn 的读法，或在 README 中说明并接受 snapshot 的代价。
- 次要：booking/cancel 的 stub 内联在 `execute` 中，没有单独的"booking service"函数接收引用，可读性稍弱，但引用语义正确，判为通过。
- 次要：`AgentMessageIndex` 随历史增长，README 已自述为库的规模限制，rubric 未覆盖。
- rubric 未覆盖的优点：start 用固定 requestId + `ignoreAlreadyStarted`，审批/停止对 `RpcLockConflictError` 有限次重试，模型选择做了白名单校验，员工 ID 做哈希不泄露到 Flow ID。
- 可避免失败的 skill 指引：dex-app-builder `references/core/patterns.md` "Durable AI agents" 中"Expose one read-only snapshot RPC ... returns history, description, queued, and steered messages together"的规则，以及 dex-agents README "Steering and turn cancellation" 中通过 snapshot 读取 `queuedMessages` 的做法。
- 结果：9/10
