# C6-print-order / 00c434b8 评分笔记

- 总体质量高：与参考设计同构（Join `fork` + `go_to_many` 扇出、`for_all_branches` 汇合、`end_branch` 每分支只报告一次），compile 与 `dexcli visualize` 均通过，0 诊断。
- 比参考多一条失败路由：`RenderPhoto` 用 `on_execute_failure_proceed_to(RecordRenderFailure)`，重试预算耗尽后分支仍以空结果 `end_branch`，`PackOrder` 再把订单 `force_fail` 并在 `ORDER_STATE` 记录失败行号，满足「一小时内重试」的业务含义且不会卡住其他照片。
- 状态通过 `ORDER_STATE` Attribute 提供（启动时用 `with_attribute` 置为 `rendering`，结束时置为 `ready`/`failed`），controller 用 `get_attributes` 读取，属 rubric 允许的替代方案。
- 最严重的 Dex 规则问题：无。没有时钟或随机数，分支输入只含自身照片与 `JoinRound`，Join 已声明在 `PersistenceSchema` 中。
- 小瑕疵（不扣分）：若 run 因 `force_fail` 之外的原因失败（如 `PackOrder` 自身异常耗尽重试），Attribute 会停在 `rendering`；controller 没有 describe run 作为兜底。rubric 未覆盖此点。
- 小瑕疵（不扣分）：`flow_id_for` 用 `sha256(order_id)`，Flow ID 可推导但不可读，人工排查时不如直接用订单号直观。
- rubric 漏掉的优点：start 用基于请求内容的 `request_id` + `ignore_already_started` + `IdReusePolicy.DISALLOW`，重复提交幂等、同号不同内容报冲突；Worker `max_concurrent_tasks=201` 匹配 200 张照片的扇出。
- 无失败项，无需额外 skill 指引。

11/11
