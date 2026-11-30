# 09e26711 (TypeScript) grader notes

- 整体质量中上：设计正确但代码极度压缩（单行多语句），可读性差。
- 并发：RPC 在 claim-state 锁下预留唯一 candidate，第二个调用者立即得到 'rejected'，属于 rubric 认可的"原子检查并记录"方案；Timer 赢时 candidate 标为 rejectedActionId，控制器据此告知未接受。
- 两个决策角色共用一个 decisions Channel，AwaitDirector 用 actionId 和 role 过滤升级前留下的经理消息，处理正确但较绕。
- 付款：reference 为 expense:<flowId>，Execute 内循环重试 + heartbeat，加 1 年重试预算。
- 控制器在决策被预留后用 getAttributes 每 100ms 轮询直到提交；skills core/rpc.md 建议用 Attribute-match 或 Step-completion 等待代替轮询（rubric 不计分）。
- 最严重的 Dex 规则问题：控制器轮询读而非用 WaitForAttributeMatch（轻微）。
- rubric 未覆盖：同上轮询问题；Timer 与经理决策同时就绪时已预留的经理决策被推翻，但调用方得到的是 pending 再被告知 rejected，结果正确。
- 无失败项，无需归因。

16/16
