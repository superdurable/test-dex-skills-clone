# C18 c5712eb9 评分笔记

- 整体质量高：三个 Flow（`TranslationJobFlow`、`AccountFlow`、`SubmissionFlow`）分工清楚，compile 和 visualize 都通过（只有 `Document` 跨文件导致的 start form 警告）。
- 账户模型和参考方案思路一致：25 个固定 worker Step，从 `waiting-documents` Channel 用 `for_one` 取文档；admit RPC 在 500 时拒绝；close 和 admit 以及 worker 的 Execute 共用 `intake-closed` 锁。
- close 的处理正确：用 `graceful_complete` 加 `Condition::graceful_completion_requested`，因为 Channel 消息优先，空闲 worker 会先把剩下的文档逐个退回 submission，再 `dead_end`。
- 和参考方案的不同点：翻译 job 由账户 Step 通过 Client 作为顶层 Flow 启动（ID 是翻译号），并用 Timer 加 `describe_flow` 轮询等待；账户重开时 start input 是 `AccountStart`，不是文档。因为 submission 一直把文档留在自己的 Step input 里，直到收到 `Started`，还会定期核对账户 run，所以文档不会丢。按 rubric 第 2 条视为等价设计。
- 最严重的 Dex 规则问题：没有违规。小毛病：`StartTranslation` 在 5 次失败后转到 `ReturnRequest`。如果 job 其实已经启动、只是通知 submission 失败，槽位会被释放，job 还在跑，短时间内可能超过 25 个并发（边缘情况）。
- 轮询等待的成本：100 个槽位每 30 秒各做一次 `describe_flow`。SubFlow 或完成通知可以避免轮询；rubric 允许顶层 Flow，所以不扣分。
- rubric 没覆盖的地方（好的方面）：submission 的 reconcile 能在账户 run 异常结束时找回文档；vendor 幂等键是翻译号；controller 提供了 lookup、stop、retry。
- rubric 没覆盖的地方（不好的方面）：retry 复用同一个翻译号，并把它当 vendor 幂等键，真实 vendor 可能对同一个键返回原来失败的 job；job 失败后，submission 状态仍停在 `translating`；代码里有 `let _ = &self.client;`、`let _ = Condition::graceful_completion_requested;` 这类无用代码。
- 对应的 skill 指引：fan-out 和 back-pressure 的 pattern（固定 worker 池加 Channel 容量检查）已经遵循；如果按 long-lived parent 的 SubFlow 做法，用 `AnyOf` 等待子 Flow 完成，可以免去 `describe_flow` 轮询和上面那个超限的边缘情况。
- rubric_passed/rubric_total: 9/9
