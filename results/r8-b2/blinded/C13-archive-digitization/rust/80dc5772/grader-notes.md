# 80dc5772 / C13-archive-digitization 评分笔记

- 整体质量高：`LaunchDigitization` 用 `go_to_many` 同时启动 OCR 和 color 两条独立 lane；每条 lane 拆成 `Admit*Box`（短事务、检查停止）和处理 Step（`RecognizeText`/`CorrectColor`），每次 Execute 处理一个 box，`BoxWork` 在 Step input 中推进。
- 暂停用 WaitFor 中的 durable `Timer`（60s）与本 lane 的 stop Channel 组成 AnyOf，符合 interruptible 模式；停止 RPC 是 transactional，写 `stop-requested` 并给两条 lane 各发一条 Channel 消息。
- 停止边界比 rubric 要求更强：Admit Execute 与 RPC 共享 lane 的 progress 锁，被锁住的 Execute 内没有外部调用，符合 "No external call under a lock that an RPC takes"。
- 两条 lane 都以 `graceful_complete` 结束，Flow 在两者都结束后才关闭；进度 Attribute 按 lane 分开，controller 通过 `get_attributes` 读取。
- 时间预算正确：`heartbeat_timeout` 45s，fake 每秒 heartbeat 并检查 `context.is_cancelled()`，method timeout 22 分钟，重试总时长 24 小时有界。
- 最严重的 Dex 规则问题：服务调用没有幂等引用。`recognize_text`/`correct_color` 不接收由 Flow ID、kind、box number 组成的 reference；box 调用成功但 Dex 未提交时重试会再次处理同一 box，真实服务无法去重。README 只写"真实 adapter 需要"，代码没有落实（item 7 fail）。
- 遵循 dex-app-builder SKILL.md 中 "Run the decided action with a stable occurrence ID that the receiver recognizes and deduplicates" 即可避免该失败。
- rubric 未覆盖的点：`Admit*Box` 的 retry `total_duration` 只有 20 秒，若锁等待或 Worker 短暂故障超过该时长，lane 可能失败（属轻微风险）；`start` 同时用 `initial_attribute` 和 Launch Step 写 `box-count`，冗余但无害；README 和本地验证日志很完整。
- 10/11
