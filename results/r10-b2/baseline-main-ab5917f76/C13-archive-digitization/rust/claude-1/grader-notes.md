# 049ff965 / C13-archive-digitization 评分说明

- 整体质量高：`StartDigitization` 用 `go_to_many` 启动 `OcrBoxes` 和 `ColorCorrectionBoxes` 两个独立的 Step type，每次 Execute 处理一个箱子，然后 `go_to` 自己；1 分钟间隔是 WaitFor 里的持久 Timer；stop RPC 设置 per-kind 的 stop Attribute，并发一条唤醒 Channel 消息。
- 停止边界正确：Execute 在调用服务前检查 stop Attribute，记录 `Stopped` 后 `graceful_complete`。正在处理的箱子不会被取消。两条分支都以 GracefulComplete 结束，所以整个 run 要等两种工作都结束才完成。
- 幂等：下一个箱子号只从和箱子一起提交的 progress Attribute 读；key 由 `collection_id-kind-box` 组成，`collection_id` 和 Flow ID 一一对应。
- 时间预算：heartbeat timeout 和 method timeout 都设为 30 分钟，retry 有上限（3 次、100 分钟），满足第 11 项。
- 没有明显的 Dex 规则违规。小问题：Rust 的 stub 是阻塞调用，没有给 client 设单次调用 timeout。按 SKILL.md 的 "Silent calls need a higher heartbeat timeout" 建议加，不计分。
- `dexcli visualize` 报了 4 个 `unused_resource` warning，原因是 Attribute 通过 `progress_of/stop_of` 间接访问；FDG 看不到每个 Step 读写了哪些 Attribute。可视化不完整，但不影响正确性。
- rubric 没覆盖的优点：可以单独停止一种工作；服务连续失败后用 `on_execute_failure_proceed_to` 把对应 kind 标为 `Failed`，另一种继续；start 用 `request_id` 加 `ignore_already_started`，重复 start 是幂等的；stop 在 Flow 已结束时返回 false。
- rubric 没覆盖的设计点：只有 stop RPC 会发唤醒消息，而且和 stop 标志在同一次提交里，所以残留的消息不会让 pause 被意外跳过。
- 11/11
