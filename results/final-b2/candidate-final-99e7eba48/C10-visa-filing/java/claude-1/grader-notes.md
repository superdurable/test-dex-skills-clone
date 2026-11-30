# c49ae6fc grader notes (Java)

- 整体质量高：结构与参考设计一致（提交 + ExecuteFailure 恢复、轮询到状态变化后由短 Step `RecordCheckStatus` 加锁提交、3 天 watchdog、14 天 Flow timeout handler、Stream + Attribute 双写）。
- watchdog 用纯 Timer + 被 approved 决策 `withCancelingSteps` 取消，由加锁的 `RecordCheckOverdue` 检查状态，保证与参考 AnyOf 方案等价。
- 最严重的问题：`portal.lookupStatus(caseId)`（VisaApplicationFlow.java:190）没有自己的调用超时；同时查询异常被吞掉当作"未知"，依赖 watchdog 收口，可以接受。
- 未设置 heartbeatTimeout，依赖 Java 默认 1 分钟；10 s 间隔可容纳，item 3 判 pass。调用超时缺失只在 item 2 计一次。
- rubric 未覆盖：`RecordCheckStatus` 在 Execute 内写 Stream，重试时可能重复一条消息（轻微）。
- 失败项原因：
  - item 2: `agent-slip` — java/primitives.md:534-536 "it calls the provider with its own timeout"，core/patterns.md:335 "Never: Call an external system without its own timeout."

rubric: 10/11
