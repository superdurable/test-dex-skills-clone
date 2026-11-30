# 077b17bb / C2-stock-transfer 评分备注

- 总体质量高：五个 Step（检查加四个阶段）各自 Execute，阶段 1 小时 `total_duration`，失败路由到 `BeginRollback` -> `ReverseTransfer`（1 天），撤销按逆序，最后 `force_fail`；直接用 HTTP 调用提供的仓库服务，没有写 stand-in。
- reference 是 `<transfer_id>:<stage>` 和 `<...>:reverse`，在重试和 Worker 重启后都不变；Flow ID 用 `IdReusePolicy.DISALLOW`，`services-summary.json` 没有重复 apply，也没有一个业务 key 用了多个 reference。
- 撤销按 Attribute 里的 `stage` 算出已尝试的阶段，把失败的那个阶段也算进去（处理 timeout_after_apply），未 apply 的撤销是 no-op，设计正确。
- `ReverseTransfer` 用 heartbeat 值做 checkpoint，记录已确认的撤销；外部调用仍然按稳定 reference 去重，没有只靠 checkpoint，符合 step.md 的规则。
- 没有发现严重的 Dex 规则违反。小问题：`heartbeat_timeout` 和 method timeout 设成一样（20s/45s），单次调用限制在 8s，余量够；`BeginRollback`、`RecordFailure` 也放在 "forward" group 里，只影响图的展示。
- 检查库存的 Step 也设了 1 小时重试，耗尽后状态是 failed（不是 refused），合理；README 写明了库存快照和扣减之间的竞态需要仓库侧预留，这一点 rubric 没有考察。
- rubric 没覆盖到的好的地方：start 用 `request_id` 加 `ignore_already_started`，相同请求重试 start 会返回原来的 run；状态里还区分了 rollback `restored` 和 `unconfirmed`。
- rubric 没覆盖到的风险：撤销过程中状态仍然是 `in_progress`，员工只能从 `rollback` 字段看出正在撤销；可以接受。
- 没有失败项，不需要额外的 skill 指导。

14/14
