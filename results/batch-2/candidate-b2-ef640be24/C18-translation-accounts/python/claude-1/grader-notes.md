# 654ed760 (Python) grader notes

- 整体质量较高：单个 dispatcher Step 用条件化 WaitFor 实现每账户 25 并发上限，翻译是带稳定 ID 的顶层 Flow，提交 Flow 用持久 Timer 循环重投，重复投递按 translation ID 去重。
- 最严重问题：关闭 intake 后若仍有等待文档，账户 run 永远不结束（vendor_account_flow.py:116），违背"然后关闭"；等待数用 Attribute 计数器而非 Channel size。
- rubric 未覆盖：ReconcileRunningJobs 每分钟 describe_flow 轮询并累积 history；waiting 计数器在 WaitFor 消费到 Execute 之间会暂时偏高（第 8 项按可见性给过）。
- item 3 原因 `agent-slip`：channel.md "RPCs always receive Channel sizes"，patterns.md 短/长寿父 Flow 的 `if Requests.size >= buffer limit`，data-handling.md:24 "One fact never has two ambiguous authorities"。
- item 4 原因 `skill-gap`：dex-sdk/references/core/patterns.md "Long-lived parent" 只写 `rpc stop() -> stopped = true` 与 `if stopped: gracefulComplete()`，未说明关闭时空闲等待者如何结束、等待中的文档如何交还，以及 run 必须结束。

7/9
