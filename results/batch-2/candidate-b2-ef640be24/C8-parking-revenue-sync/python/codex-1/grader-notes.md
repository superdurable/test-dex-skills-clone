# e9f91d5a 评分笔记（Python）

- 总体：结构可用但偏简。调度部分正确（go_to_many、单 Channel 带 skip 标志、按 total 截止）；结果与决策都汇入一个 EVENTS Channel，由单个 CollectResults 循环串行处理，用 done==total 控制完成。
- 最严重问题：BookExport 没有设置 heartbeat_timeout（默认 1 分钟）和 retry total_duration（默认 4 小时）。真实导出静默运行 2 小时会在 1 分钟时失败，三次尝试也装不进默认预算（parking_flow.py:83-86）。
- 第二个问题：retry/skip 决策 RPC 只检查未加锁的 STATE 快照，不认领（:158-172）。同时发出的两个决策都返回 True，后一个被静默丢弃。因为 EVENTS 是 FIFO，残留消息不会决定下一次失败，但操作员拿到的确认是错的。
- 其他：workspace 中提交了 .dex-data 运行数据和 definitions/；requirements 固定 1.45.16。
- 失败项原因分类：
  - #6 `skill-gap`（total duration）：dex-sdk/references/core/step.md:154 只说 "its default is long"，有误导，也没要求预算覆盖 3×方法超时。另有心跳部分属 `agent-slip`：core/step.md:165 明确写了默认心跳很短，静默调用要把心跳超时提高到方法超时。
  - #8 `skill-gap`：dex-sdk/references/core/patterns.md:413-423 的 Manual recovery 骨架只写 "rpc retry -> Retry.publish()"，没有要求决策 RPC 在精确实例锁下检查并认领，也没有"每次失败最多一个决策"的规则。

rubric_passed/rubric_total = 10/12
