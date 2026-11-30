# fd9fb462 grader notes (C6-print-order, rust)

- 总体质量高：采用 rubric 允许的 Channel ForN 方案；每个 RenderPhoto 在同一个 Execute 中 publish 并 dead_end，失败 attempt 的 publish 被丢弃，结果恰好一次。
- 时间预算完整：method 与 heartbeat timeout 600 s，retry total_duration 1 小时（SKILL.md:251）。
- 重试耗尽走 RejectOrder：写 status=failed 和 failure-reason 后 force_fail，状态读取不会停在 rendering。
- 无 Dex 规则违规。
- rubric 未覆盖：validate（src/order.rs:31-35）拒绝重复的 photo ID，而题目没有说同一订单内 photo ID 唯一（同一照片可能以两种尺寸出现）；PackOrder 按 photo ID 一对一匹配结果（flow.rs:153-166）也依赖这个自加的假设。这里按"合理解读"处理，不计分。
- rubric 未覆盖：ForN 依赖 Channel 只收到本 run 的 RenderPhoto 消息；如果有其他发布者写同一 Channel，匹配会失败并以 RenderResultMismatch 重试，而 Join 方案没有这个风险。
- rubric_passed/rubric_total: 11/11
