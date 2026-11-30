# 0b0a0139 (Java) grader notes

- 整体质量较好：visit 是独立 top-level Flow，Client 用稳定 ID 和 21 天 Flow timeout 启动，结果通过 RPC 发回 visit-results Channel；撤回 Channel 在每个等待里排第一。代码非常紧凑，几乎没有注释和错误处理。
- 最严重的问题：决策后用 forceCompleteIfChannelsEmpty 把迟到的撤回转去 Withdraw，违反"决策后的撤回不改变结果"，status 会从 approved 被改写成 withdrawn。
- rubric 没覆盖：申请自己也有一个 21 天 Timer，与 visit 的 Flow timeout 重复；超时与撤回同时就绪时 Timer 先赢，靠 forceCompleteIfChannelsEmpty 兜底，status 会短暂显示 declined。
- 失败项原因：
  - item 4: `agent-slip`，skills patterns.md:593 明确写 "Treat not found, not active, and closing from StopFlow as already stopped"；代码只 catch 了 FlowNotActiveOrNotFoundException（Execute 重试后最终收敛，但规则没遵守）。
  - item 6: `skill-gap`，channel.md:32 和 patterns.md:377 推荐用 ForceCompleteIfChannelsEmpty 排空 Channel；patterns.md:592 只把"决策消费后的取消不改变结果"写成 recipe 的性质，没有明确禁止在关闭时排空取消 Channel。本批 3 个 run 犯同样错误。

rubric_passed/rubric_total: 12/14
