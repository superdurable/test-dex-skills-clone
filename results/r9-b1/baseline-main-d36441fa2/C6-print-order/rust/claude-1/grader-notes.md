# C6-print-order / 0c2e363a 评分笔记

- 总体质量高：`PrintOrderFlow` 用 Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`CollectRenderedPhotos` 用 `for_all_branches(round)` 等待全部分支，再用 `branch_results` 生成 packing summary 并 `force_complete`；与参考答案（Await Parallel Steps）结构一致。
- 亮点（rubric 未覆盖）：`on_execute_failure_proceed_to(&RecordRenderFailure)` 在一小时重试用完后仍以 `end_branch` 上报失败结果，保证 Join 一定能收齐、run 不会永远卡在等待；`execute_method_timeout`/`heartbeat_timeout` 设得比几分钟的渲染长，避开默认 heartbeat 超时；controller 用内容 hash 做 Request ID + `ignore_already_started`，重复提交幂等。
- 无严重 Dex 规则违规。
- 次要问题 1：controller 只读 `ORDER_STATUS` Attribute，不 describe run，且未设置时默认显示 `rendering`（main.rs:41）；若 run 被终止或在 Collect 之外失败，员工仍会看到 `rendering`。skills 中"状态以 run status 为准、Attribute 作补充"的建议可避免。
- 次要问题 2：flow.rs:161 注释声称渲染服务按 (order, photo) 去重，但 `render_photo` 并未收到任何幂等键；对真实外部服务而言，重试时的幂等性只是声明而未实现。skills 的"外部调用传 idempotency key"规则可避免。
- 次要问题 3：任一照片最终失败时整单 `force_fail` 且不产出 summary；提示词未定义该情形，README 已写明假设，可接受。
- `CollectRenderedPhotos` 中 `dedup_by_key` 多余（`end_branch` 已保证每分支一次），无害。
- `wait` 子命令丢弃 `wait_for_flow_with_timeout` 的结果并 `sleep(100ms)` 再读 Attribute，不如直接用返回的 output，但不影响正确性。
- rubric 未区分"重试耗尽后的处理"，本解答在这一点上比参考答案更明确（参考答案 reference/rust/src/flow.rs:92-97 只设重试、无 recovery Step，耗尽后按默认行为让 run 失败）。

rubric_passed/rubric_total: 11/11
