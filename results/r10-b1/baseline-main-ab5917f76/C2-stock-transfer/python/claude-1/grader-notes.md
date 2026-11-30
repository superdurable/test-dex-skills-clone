# d6ad07ea / C2-stock-transfer 评分说明

- 整体质量高：四个阶段各自一个 Step，1 小时 `total_duration` 重试，`on_execute_failure_proceed_to(BeginReversal)` 路由到逆向链，逆向每步 1 天重试，`MarkFailed` 以 `force_fail` 结束；`transfer-status` Attribute 区分 in_progress/completed/refused/failed，controller 用 `get_attributes` 读取。
- 逆向设计与参考不同但正确：用 `transfer-completed-stages` 记录进度，`BeginReversal` 从"失败的那一阶段"开始（考虑了超时后已生效的情况）倒序撤销，每个 reverse 带原始 reference，未生效时为 no-op，满足第 5 条。
- 额外做得好：reference 为 `<transfer_id>:<op>` 与 `<transfer_id>:<op>:reverse`；start 用确定性 `request_id` + `ignore_already_started` + `IdReusePolicy.DISALLOW` 去重；逆向 1 天仍失败时走 `AbandonReversal` 标记需人工处理。
- 未发现严重 Dex 规则违规。
- 小问题（rubric 未覆盖）：`BeginReversal` 在 `WriteDispatchNote` 失败时读取从未写过的 `COMPLETED_STAGES`，依赖 SDK 实现对 int 返回 0（`_invocation_context.py:374`），而 `Attribute.get` 文档写的是未设置时抛 `KeyError`，属于依赖未文档化行为；更稳妥是在 start 时用 `with_attribute` 初始化为 0。
- 小问题：`AbandonReversal` 在 `DETAIL` 未设置时会拼出字符串 "None; ..."，仅影响展示。
- 小问题：`RemoveUnits` 对业务拒绝直接 `go_to(BeginReversal)`，属于合理设计；`CheckStock` 重试 1 小时耗尽后标为 failed 而非 refused，也合理。
- 假仓库服务是无状态的固定返回，没有真正模拟 reference 去重，但符合"返回固定结果"的要求。
- 所有条目通过，无需引用 skill 指导来解释失败。

14/14
