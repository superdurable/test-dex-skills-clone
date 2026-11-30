# C6-print-order / 5b5a4454 评分说明

- 整体质量高：Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等全部分支，`end_branch` 保证每张照片结果只出现一次；compile 与 visualize 均通过。
- 时间预算正确：`execute_method_timeout` 5m30s、`heartbeat_timeout` 6m 覆盖 5 分钟的无心跳调用；retry 总时长 1h；同步 `urllib` 调用设了 310s 客户端超时（是 socket 级超时而非总时长，可接受）。
- services-log 佐证：注入 3 次 unavailable 后，只有失败的照片单独重试，每个 (order_number, photo_id) 只 applied 一次，无重复效果。
- 无严重 Dex 规则违规。
- rubric 未覆盖的问题（偏坏）：增加了 `RenderGaveUp` 失败路由，一小时重试耗尽后以 status=failed 结束分支，订单仍被标记为 "ready" 并带失败结果；这与 prompt "An order is ready only when every one of its photos is rendered" 的字面要求有冲突，更好的做法是把订单标为需人工处理或失败状态。rubric item 2 只检查等待全部分支，故未扣分。
- rubric 未覆盖的问题（偏坏，次要）：`StartRendering` 校验失败时 `force_fail`，但 start 选项已把 `order-status` 设为 "rendering"，失败的 run 读状态仍显示 rendering（controller 已先校验，实际影响小）。
- rubric 未覆盖的优点：start 使用稳定 `request_id` + `ignore_already_started`，重复提交同一订单不会启动第二个 run；状态与摘要用 Attribute 读，并同时作为 run output。
- 若遵循 skill 中 "失败路由要表达业务结果" 的指导，应把耗尽重试的照片映射为订单的明确失败/待处理状态，而非 "ready"。
- 11/11
