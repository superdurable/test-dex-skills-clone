# adf1d474 / C5-supplier-confirmation 评分说明

- 整体质量：设计简洁正确。一个 `AwaitAnswer` 等待 `AnyOf(confirmations, declinations, cancellations, Timer 48h)`，确认在声明顺序第一位（定义 (b)），Timer 由“没有消费任何消息”推断，三个分支 graceful complete，`HandOffToFulfilment` 在 Execute 里调用真实的 fulfilment 服务（services-log 只有一次 applied，没有重复）。
- 客观检查：compile pass；`dexcli visualize` fail，原因是 `package.json` 用了 `typescript ^7.0.2`，TS 7 不提供旧的 compiler API，analyzer 报 `typescript_analyzer_failed: Cannot read properties of undefined (reading 'Latest')`。按 SDK 发布时验证过的 TypeScript 5.x 锁版本就能避免。
- 最严重的 Dex 规则问题：没有明确违规。最大的隐患是 RPC 对 `outcomeAttr` 加锁并读取，而它要等 Execute 提交后才变化：Timer 已经触发、Execute 还没提交时到达的回复会被 publish 并返回 `accepted`，但结果仍是 cancelled，调用方收到的“已接受”有误导。skill `polling-and-timers.md` 的两种做法（只 publish、不加锁，或用 reply window 在 RPC 里关窗）都能避免这个半吊子状态。
- 脆弱点：`outcomeAttr` 的初始 `pending` 只来自 controller 的 `InitialAttribute`（src/main.ts:81,103）。别的 Client 不带它启动时，所有 RPC 都返回 `unknown` 且不 publish，Timer 到期后 Execute 走 `already-decided`（:59-61），outcome 一直为空。
- 业务风险：controller 把 HTTP body 里的 `answerWindowMs` 直接传进 Flow 输入（src/main.ts:79），任何调用方都能改掉 48 小时期限；这是测试钩子漏到了对外接口，rubric 没覆盖。
- 时钟：Timer 时长来自输入，不读时钟，结果等价，不扣分。
- 错误处理：closed run 的判断用 `error.name.includes("NotActive"|"Closing")` 字符串匹配，能工作但不如 `instanceof FlowNotActiveOrNotFoundError`；`RpcLockConflictError` 没有有界重试，会变成 500（skill `typescript/error-handling.md` 建议有界重试）。
- fulfilment 失败没有失败路径（默认无限重试），outcome 在交接前就已写成 `confirmed`；rubric 未要求。
- rubric 漏掉的：可被客户端改写的期限、依赖初始 Attribute 的启动约束、Timer 与 Execute 之间“accepted 但无效”的回复。

13/13
