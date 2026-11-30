# 4c1fd6e6 C18-translation-accounts 评分笔记

- 整体质量高：三个 Flow 各司其职。`TranslationFlow` 是顶层 Flow（ID `T-<submission>`），`AccountFlow` 固定 25 个 slot，加一个 500 上限的 `waiting` Channel，`SubmissionFlow` 做持久的重复提交。编译和 `dexcli visualize` 都通过，services log 里 69 次调用没有重复生效。
- 关闭 intake 的做法与参考不同但正确。参考给每个 worker 发一条 notice，这里用 `ShutDown` 的 GracefulComplete 加上 `AnyOf(WAITING, graceful_completion_requested)`。按 skill，Channel 优先于 graceful completion，所以等待中的文档会被取出，经 `ReturnDocument` 交回新的 `SubmissionFlow`；空闲 slot 返回 DeadEnd，run 能正常结束。
- 译文任务的等待方式：父 Flow 用 Timer 加 `describe_flow` 按 Run ID 轮询，符合 flow.md 里"按 claimed run 读状态直到关闭"的模式。代价是每个忙碌 slot 每 15 秒产生一次 Step 执行，history 和负载偏重。rubric 没有考察这一点。
- 被拒后的重新提交用的是固定 15 秒 Timer 的 GoTo 循环，不是 error 加 retry backoff。skill 说"not ready 是正常循环"，所以算通过。缺点是没有退避，长时间满载时轮询频繁。
- 账户 run 的 start input 只有账户名，文档在 start 之后再用 RPC 投递，提交 Flow 在被接受前一直持有文档，所以没有 start 文档丢失或开场超额的问题。
- 没有发现严重的 Dex 规则违反。
- rubric 未覆盖（不计分）：operator retry 复用同一个 vendor 引用 `T-<submission>`。vendor 把同一引用的重复请求当作一次翻译，所以 4xx 永久失败之后重试可能拿回同样的结果，等于没有真正重试。`StartTranslation` 遇到 `FlowAlreadyStarted` 时直接丢弃文档，前提是该翻译已由别的请求完成。
- 阻塞 I/O 没法响应取消，但 ureq 设了 6h15m 的客户端超时，满足建议。
- 本 run 没有失败项，不涉及需要补充的 skill 指引。

10/10
