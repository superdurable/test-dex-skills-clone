# b41ac43b / C6-print-order 评分说明

- 整体质量高：与参考答案同构（Join fork -> `go_to_many`，每张照片一个 `RenderPhoto` branch，`PackOrder` 用 `for_all_branches` 等待并以 `graceful_complete(summary)` 完成），编译和 `dexcli visualize` 均通过（仅 2 个 `start_input_unresolved` warning，因 `PrintOrder` 定义在 `src/model.rs`）。
- 最严重的 Dex 规则问题：无。重试策略（1h `total_duration`，5 min 上限）、10 min execute/heartbeat timeout、bounded branch input、Join 声明都正确。
- 超出 rubric 的优点：`on_execute_failure_proceed_to(RecordRenderFailure)` 让重试耗尽的照片也用 `end_branch` 报告一次结果，订单不会永远卡在等待；summary 按 `position` 排序，重复 photo ID 也不会合并。
- 超出 rubric 的优点：controller 用稳定 `request_id`（订单内容哈希）+ `ignore_already_started`，符合 SDK 文档的幂等启动写法；fake service 的 render key 按 Flow ID + position 稳定，便于真实服务去重。
- 小瑕疵（未扣分）：状态只读 `ORDER_STATUS` Attribute，不 describe run；若 run 因 Flow timeout 或被 terminate 结束，Attribute 仍显示 `rendering`。另外有照片失败时 run 以 `force_fail` 结束（summary 仍写入 Attribute），这是合理的业务扩展，prompt 未要求。
- 小瑕疵（未扣分）：`SplitOrder` 再次调用 `validate()` 并在 Flow 内 force_fail，与 controller 的校验重复，但无害。
- rubric 遗漏：未检查 branch 失败（重试耗尽）后订单是否还能结束；本解答处理得好，若其他解答没处理会卡死但 rubric 不会发现。
- 无失败项，无需引用 skill 指导来避免失败。

11/11
