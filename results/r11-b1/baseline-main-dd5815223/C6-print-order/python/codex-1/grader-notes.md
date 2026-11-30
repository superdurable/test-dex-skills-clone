# b072443f / C6-print-order 评分备注

- 整体质量：结构正确且清晰。`DispatchPhotos` 用 Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等全部分支，`end_branch` 每分支只报一次结果，Join 与 `ORDER_STATE` 都声明在 `PersistenceSchema`。compile 与 visualize 均通过，并附带本地验证脚本。
- 最严重的 Dex 规则问题（item 10 失败）：`photo_print.py:118` 在 Execute 里用 Worker 本地 `time()` 算出 deadline 写进分支输入，`photo_print.py:147-153` 又用 `deadline - time()` 加 `asyncio.timeout(remaining)` 截断正在运行的渲染，到期后直接以失败结束分支。这属于时钟判定中的"截断进行中的 attempt / 依赖 Worker 本地时钟"，会丢弃 1 小时重试预算（从首次 hand-out 起算）本来允许的结果；多 Worker 时钟偏差也会移动截止时间。
- 已有的 `RetryPolicy(total_duration=1h)` + `on_execute_failure_proceed_to(RecordRenderFailure)` 本身就满足"最多试一小时"，手写 deadline 是多余且有害的重复。
- rubric 未覆盖的好点：失败路径完整（任何照片耗尽预算后其余分支照常结束，订单以 `failed` 状态和失败行号结束）；`request_id` 用 `flow_id/position` 作为渲染幂等键；按行号排序汇总，重复 photo ID 也不丢；Worker 并发 201 槽位覆盖最大订单。
- rubric 未覆盖的弱点：状态只靠 Attribute，缺省视为 `rendering`，若 Flow 因意外原因关闭而未写 Attribute，staff 会一直看到 rendering（没有 describe 运行状态作为兜底）；Flow ID 用调用方提供的 order_id，订单号不在输入里，问题不大。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/step.md:156`（"Keep trying for up to X" 就是 retry total duration 加 failure route，Step 不自己计算 deadline 或预算守卫）以及 `patterns.md:458,469`（Step 代码不计算 deadline，输入不携带 deadline；不要手写与 method timeout 或 retry total duration 重复的 deadline）。
- 10/11
