# C6-print-order / 2f271039 评分笔记

- 总体质量高：Rust 解法用 Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`AwaitAllPhotos` 用 `for_all_branches(round)` 等齐全部分支后生成 `PackingSummary` 并 `graceful_complete`，编译与 `dexcli visualize` 均通过。
- 重试设计正确：`RenderPhoto` 的 `execute_retry` 以 `total_duration(3600s)` 为准（`maximum_attempts(30)` 配合 10s 起步、上限 300s 的退避，总时长超过一小时，不会提前截断），单次 execute 超时 600s，覆盖“几分钟一张”。
- 比参考答案多做了一步：`on_execute_failure_proceed_to(&RecordPhotoRenderFailure)` 让重试耗尽的照片也通过 `end_branch` 报告一次结果，订单不会永远卡在等待中；最终以 `render-failed` 状态 + `force_fail` 结束，同时保留 summary 供员工查看。这是合理的业务补充，rubric 未覆盖。
- 控制器：`start_flow_with_options` 用订单号作 Flow ID，加 `request_id`（订单内容摘要）+ `ignore_already_started` + `IdReusePolicy::Disallow`，重复提交幂等；读取用 `get_attributes` 一次读状态和 summary，`FlowNotFound` 返回 `None`。
- 最严重的问题（未扣分，属于次要设计瑕疵）：`RENDER_SERVICE` 是进程级 `OnceLock` 全局变量，`OrderFlow::new` 里 “first set wins”，同一进程内用不同 service 构造多个 `OrderFlow`（例如测试里换 fake）会静默使用第一个；这偏离构造注入的做法，但不影响 Dex 确定性或持久语义。
- 次要：`(Some(STATUS_RENDERING), _) | (None, _) | (Some(_), _)` 这个 match 分支冗余；控制器没有用 describe / wait-for-result，而是只读 Attribute，rubric 允许。
- rubric 未覆盖的优点：分支结果按 `line` 排序、照片数 1..200 校验、渲染服务使用每张照片稳定的幂等 key（`{flow_id}-line-{line}`）。
- 无 rubric 失败项，因此无需指出对应的 skill 指引；全局 service 一项可改为在 Step 内直接调用固定结果函数（参考答案的做法），或把依赖做成 Step 的字段。

11/11
