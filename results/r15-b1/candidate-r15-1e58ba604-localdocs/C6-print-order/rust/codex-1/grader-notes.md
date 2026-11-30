# 81b3ea6c / C6-print-order 评分笔记

- 整体质量高：Join fork + go_to_many 每张照片一个 `RenderPhoto` 分支，`FinishOrder` 用 `for_all_branches` 等全部分支，汇总在 Execute 中构造并 `force_complete`，同时写 `packing-summary` Attribute。
- 渲染调用真实的 provided service（`src/flow.rs:224-229`），在 Execute 中；1 小时 `total_duration` 重试，method/heartbeat timeout 315s 覆盖 5 分钟调用；阻塞 reqwest 有 305s 客户端超时（推荐项已满足）。余量仅 10s，偏紧但成立。
- 分支用 `report_branch_result` + `dead_end`，与 SDK 1.45.8 的 `end_branch` 等价；结果随方法提交保存，重试不会重复。
- 有失败路线：重试耗尽后 `on_execute_failure_proceed_to(RecordRenderFailure)` 把失败上报同一 Join，其他照片不受影响；任一失败则 run `force_fail` 并写 `failed-photos` Attribute。这一业务取舍合理，rubric 未覆盖。
- services-summary 中 `P-repeat` 被 applied 两次，是该测试订单含两行相同 photo ID（各自一行一个渲染），不是重试导致的重复渲染。日志也显示注入的 unavailable 故障被重试成功。
- 未发现 Dex 规则违规。小问题：Flow ID 强制等于 order_number（不符时 force_fail），controller 直接用订单号作 Flow ID，没有加前缀命名空间，仅风格问题。
- rubric 未覆盖的优点：输入校验、按 index 检测缺失/重复结果、Worker 槽位按 200+1 配置。
- 无失败项，无需额外 skill 指引。

11/11
