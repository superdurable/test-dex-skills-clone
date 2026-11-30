# C6-print-order / cbaef6cb 评分笔记

- 整体质量高：Join fork + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`end_branch` 报告结果，`AwaitRenders` 用 `for_all_branches` 等全部分支后建 packing summary 并 `graceful_complete`，结构与参考答案一致。
- 调用 provided render service（`DEX_TEST_SERVICES_URL` + `/render/photos`），在 Execute 中；服务日志显示 2 次 503 后各照片独立重试成功，无重复 applied，无多 reference。
- 时间预算正确：`execute_method_timeout` 6 min、`heartbeat_timeout` 6 min 覆盖静默 5 min 调用；ureq 设了 5m20s client timeout（Rust 阻塞 I/O 推荐项，已满足）；retry 1 h 有界，并有 `on_execute_failure_proceed_to(RecordRenderFailure)` 失败路由。
- 未发现 Dex 规则违规。
- 小问题（不扣分）：controller 通过 read-only RPC `GetOrderState` 读 Attribute，需要 Worker；Rust SDK 1.45.8 已有 `Client::get_attributes`（无需 Worker、读已关闭 run），skill 中 client.md 的 Attribute 读更直接。
- 小问题（不扣分）：`execute_method_timeout` 与 `heartbeat_timeout` 都是 6 min，与 5m20s client timeout 之间余量只有 40 s，可接受。
- 小问题（不扣分）：`RecordRenderFailure` 一张照片超时即 `force_fail` 整单并取消其他分支；需求未规定失败行为，README 已声明此假设。
- rubric 未覆盖：render service 无幂等键时超时重试可能重复渲染（服务按 order_number+photo_id 为 key），README 已说明假设；summary 额外带 order_number 无害。
- 没有失败项，无需引用 skill 补救。

11/11
