# 029df42d / C1-expense-approval 评分笔记

- 整体质量高：TS 编译与 `dexcli visualize` 通过（仅 1 个 `start_input_unresolved` warning，因 `Claim` 类型在另一个文件）。流程 `ReviewClaim -> AwaitManagerDecision(AnyOf Channel + 3 天 Timer) -> AwaitDirectorDecision(无 Timer) -> ApplyDecision -> PayClaim` 完整覆盖业务要求。
- 并发决策：`submitDecision` 为 transactional RPC，锁 `decision-phase` Attribute，校验阶段并原子置为 `decided`，后到者得到 `accepted:false` 和原因；与参考的"锁冲突或错误"不同，但属于"检查并记录 decided 原子完成"的可接受替代，调用方能看到拒绝。
- 亮点：Timer 与已接受的经理决策竞态时，`AwaitManagerDecision.execute` 在同一把锁下检查 `decided`，转到 `TakeLateManagerDecision` 消费已发布的决策，避免丢失决策；rubric 未覆盖这一点。
- 亮点：付款用 `context.flowId` 作 reference；有限重试后 `ExecuteFailure.proceedTo(WaitBeforePaymentRetry)` 用 15 分钟耐久 Timer 无限循环，可覆盖数小时宕机。controller 的 start 用稳定 `requestId` + `ignoreAlreadyStarted`，按 SDK 1.45.16 文档语义正确；同号不同内容的 claim 返回 `conflict`。
- 额外：RPC 校验 actor 是否为该 claim 的 manager 或配置的 finance director，rubric 未要求。
- 无明显 Dex 规则违规。小瑕疵：`PayClaim` 设了 `heartbeatTimeoutMs` 却从不 heartbeat（有 30s execute timeout 兜底，无实际影响）；`AwaitManagerDecision` 的 `executeRetry` 30 秒内 3 次且无失败路由（execute 为纯函数，风险很低）；`requestId` 拼接了 description，过长时可能超长度限制。
- rubric 遗漏：未检查 Timer/决策竞态的处理，也未检查重试循环导致的 history 增长（每 15 分钟一轮，数小时内可接受）。
- 无失败项，无需引用 skill 指引补救。

16/16
