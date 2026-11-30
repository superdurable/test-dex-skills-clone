# 70023c48 (TypeScript) grader notes

- 整体质量中等：visit 是独立 Flow，Polling 等结果，代码和注释用心；但撤回没有用 Channel，而是 RPC 直接改 status、取消 Step、启动关闭 Step，决策 RPC 也在 handler 里直接写最终 status。
- 最严重的 Dex 规则违反：在 RPC handler 里决定业务结果（rpc.md:75），因此失去了"同时到达时撤回优先"，变成先到先得。
- 业务问题：visit 没有 Flow timeout，21 天靠 method timeout，Worker 重启触发 heartbeat 超时就把 visit 当作 timed-out 失败，应用随之 declined。
- rubric 没覆盖：撤回落在 StartHomeVisit 两次重试之间时（锁已释放、visit-number 未写入），CloseWithdrawnApplication 不会停止已启动的 visit。
- 失败项原因：
  - item 3: `agent-slip`，SKILL.md:47 "Queued command ... Channel, published through an RPC"，rpc.md:75 "Do not decide the outcome in the handler"，patterns.md:568-584 cancel recipe 都写清楚了。
  - item 4: `agent-slip`，patterns.md:593 要求把 closing 当作已停止；代码 rethrow FlowClosingError（重试会收敛，但规则没遵守）。
  - item 5: `agent-slip`，patterns.md:591 "List the cancel condition first in every wait"，需要撤回 Condition 才能赢平局。
  - item 8: `agent-slip`，patterns.md:589 "Set a Flow timeout on every child"，flow.md:108 与 SKILL.md:130 都要求整体期限用 Flow timeout。

rubric_passed/rubric_total: 10/14
