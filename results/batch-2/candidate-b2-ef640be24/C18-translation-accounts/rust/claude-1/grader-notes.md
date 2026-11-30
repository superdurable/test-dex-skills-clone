# 30bc917a (Rust) grader notes

- 整体质量较高：dispatcher 用 range(1, 空闲槽位) 限 25 并发；关闭时唤醒、把等待文档逐个交还给提交 Flow，run 在清空后结束；翻译是以提交号为 ID 的顶层 Flow。
- 最严重问题：提交 Flow 的 epoch 机制与账户的去重不一致，RPC 结果不明后再投递会让账户回 Accepted 但队列里仍是旧 epoch；关闭时的 Returned 被忽略，文档永久卡住（违背"绝不丢失"）。
- rubric 未覆盖：Worker max_concurrent_tasks=64，而 4x25 个 Translate 长 Execute（最长 12h）会占满槽位；等待数用 Attribute 列表而非 Channel size。
- item 3 原因 `agent-slip`：channel.md "RPCs always receive Channel sizes"，patterns.md `if Requests.size >= buffer limit`，data-handling.md:24 "One fact never has two ambiguous authorities"。
- item 6 原因 `agent-slip`：rpc.md:94 "A call that times out or returns UNAVAILABLE has an unknown outcome"，error-handling.md:185 "Make RPC handlers safe to repeat"；去重回复未携带新 epoch。

7/9
