# 10d10a10 (TypeScript) grader notes

- 整体：业务设计完整且考虑周到：top-level FieldworkFlow + 稳定编号 + 30 天 Flow timeout（HANDLER）；study 用 Channel 收集结束消息，31 天 reconcile backstop；quick study 用 StopFlow FORCE_COMPLETE 停掉剩余 fieldwork，竞态中先结束的记为 ended；controller 的 stop 会主动通知所属 study。
- 主要缺陷不在 rubric 内：dexcli visualize 两个文件都失败（14 个 error）。原因是 StudyFlow 把 Step 通过闭包 `() => this.collectOutcomes` 传给 start Step 再 goToMany，FieldworkFlow.handleTimeout 调用构造参数属性 notifyStudy，analyzer 判定 dynamic_class / unknown_step_target / dynamic_step_target。运行时应可工作，但 FDG 和 Dex Web 图不可用。
- 次要：fieldwork 在 RunFieldwork 中阻塞 30 天的 Execute（executeMethodTimeoutMs 30 天），真实系统应走 Polling pattern；late-bound holder 注入 Client，与 reference 的 provider 等价。
- 没有失败项。
- 9/9
