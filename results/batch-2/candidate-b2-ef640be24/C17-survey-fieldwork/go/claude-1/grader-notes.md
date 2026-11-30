# 7b9fe848 (Go) grader notes

- 整体质量高：选用 top-level FieldworkFlow + Client 启动（稳定 Flow ID、Request ID、IDReuseDisallow），fieldwork 结束时用 RPC 往 study 的 Channel 发消息，study 用 AttributeMap 去重累计；controller 覆盖 start/lookup/stop/retry 全部动作。
- 30 天期限用 fieldwork 内部的 durable Timer 分支 + ForceFail 实现（不是 Flow timeout），对直接启动的 fieldwork 也生效，按等价机制计为通过。
- 最严重的问题（item 6）：quick study 达到 quorum 后，在 stopRemainingFieldwork 之前刚结束的 fieldwork，StopFlow 返回 not active，stopOne 返回 false，它的 Channel 消息无人消费，报告里既不在 ended 也不在 stopped。
- rubric 未覆盖：fieldwork team 用 controller StopFieldwork（Dex StopFlow cancel）停掉的 fieldwork 不会通知 study，full study 要等 31 天 reconcile 才收尾（不会卡死，但延迟很大）。collectResponses 用 30 天的 ExecuteMethodTimeout 阻塞调用，实际应走 Polling pattern。
- 失败原因分类：
  - item 6: `skill-gap` — skills 把"top-level 子 Flow + Client 启动 + 等完成消息"作为 SubFlow 之外的路线（flow.md「Own downstream starts durably」70-80），但 flow.md 和 patterns.md「Wait for half」(209-223，只有 SubFlow 版本) 都没说这种等待会漏掉 quorum 之后才结束的子 Flow：StopFlow 报 not active 时要读它的终态结果并计入报告。
- 8/9
