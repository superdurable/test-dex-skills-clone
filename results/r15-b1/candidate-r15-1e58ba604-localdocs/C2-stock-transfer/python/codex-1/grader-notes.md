# 40ca3fc9 / C2-stock-transfer 评分笔记

- 总体质量高：四个阶段各自一个 Step，每个都有 1 小时 `RetryPolicy(total_duration)` 和 `on_execute_failure_proceed_to(BeginReversal)`；冲正 Step 1 天预算，用尽后进入 `ReversalUnconfirmed`，状态仍可读为 failed。
- reference 为 `warehouse-transfer:<flow_id>:<stage>` 与 `...:reverse:<stage>`，跨尝试和 Worker 重启稳定；服务日志 `applied_more_than_once`、`several_references` 均为空。
- 冲正包含失败的那一阶段（可能 timeout_after_apply），依赖服务"未应用则不变"的语义，比只撤销已确认阶段更稳妥。用 heartbeat 记录已确认的冲正，API 在 dex-python-sdk 1.45.17 中真实存在。
- 最严重的 Dex 规则问题：无。外部调用全在 Execute；WaitFor 只有固定 10s Timer（用来等待可能在途的请求结束），不依赖时钟。
- rubric 未覆盖的不足：单个冲正失败时会继续撤销更早的阶段，下一轮再重试后面的阶段，冲正顺序可能不再严格倒序（例如源仓库先加回库存、目的仓库还没扣回，短时间内总库存虚高）。最终状态正确，所以第 5 项判通过。
- rubric 未覆盖的不足：库存检查只是快照，没有预留；README 已说明这一假设。
- rubric 未覆盖的优点：库存检查不可用 1 小时后结束为 failed（与 refused 区分），零写入；controller 用 payload 哈希作 `request_id`，加 `ignore_already_started`、`IdReusePolicy.DISALLOW` 给重复提交去重；Attribute 在 start 时预置初始状态。
- 无失败项，不需要补充 skill 指引。

14/14
