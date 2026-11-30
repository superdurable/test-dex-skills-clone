# af6b03aa / C20-travel-assistant 评分笔记

- 总体质量高：单条 Step 链保证一次只跑一个 turn；`TURN` lock 把 Stop、审批和所有写 turn 的 Step 串行化；`ApplyPayment` 先 lookup 再 apply，每次重试都用同一个 reference；重试用尽后由 `ReconcilePayment` 记为 unknown；Stop 只取消没有外部副作用的 Step。
- 最严重的 Dex 规则问题：完整历史没有放进 sequentially chunked AttributeMap，而是每满 32 条就写进 Worker 本地的 SQLite（`transcript.py`），controller 再读本地文件。skill 规定 "Dex is the default store"，加外部存储要先考虑 chunking；本地文件在多 Worker 部署下也不成立。不过 skill 允许 "archiving old chunks"，而且写入是幂等的、先写再推进 cursor，所以第 2 项按"可接受的替代设计"判通过。
- summary 覆盖的范围没有显式存下来，要靠 `recent[0].sequence` 推出来。`summarize` 在 `append_message` 里调用，所以会在 `stop_turn` RPC 和持锁的 Step 里跑。它现在是确定性函数；如果换成 LLM，就违反"模型只在 Execute 里调用"。
- reference 按 turn 生成（`reference_for(turn_id)`），所以每个 turn 最多一笔扣款。真实模型如果在同一 turn 里再提一笔，lookup 会拿到第一笔的 receipt，被判成不匹配，最后记为 unknown。不会重复扣款，但第二笔做不成。
- Stop 发生在等待审批时，没有给那次 proposal 单独写 canceled 结果，只追加了一条 "Answer stopped."。skill 的 Durable AI agents 一节要求 "write cancellation results for planned calls that never started"。rubric 对此没有单独扣分。
- search/policy 由模型替身在内部调用，没有当成 tool call/tool result 写进历史。rubric 没覆盖这一点。
- `DRAFTS` 每个词都写一次完整前缀快照，写入量是 O(n^2)，长回答可能撑满 4 MiB 的 Stream capacity（不计分）。
- 遵循 patterns.md "Own the model context in Dex"（chunked AttributeMap，并显式存 summarized range）和 "Approvals"（每次调用用稳定的 call ID），就能避免上面的问题。

rubric_passed/rubric_total: 10/10
