# 2dcb62ce (Rust) grader notes

- 整体质量高，设计完整。provider 和站点请求都是 open/poll/close 的轮询循环，带 heartbeat，并检查 `context.is_cancelled()`，取消时会结束请求或撤回。派车引用稳定，另有撤回失败和派车失败的恢复路由。
- 两段并行都用"内部 Channel + 仲裁 Step"代替 skill 推荐的 first-win 和 Join partial join。定位那段，winner 不直接取消兄弟 Step，而是由 `AwaitLocation` 读到第一个 Found 后按 Step type 取消三个 lookup Step。比参考设计多一次提交，但保证相同（持久、按提交顺序、无竞争），判为通过。
- 三个 provider 各用一个 Step type，属于 rubric 接受的替代方案。
- 不是错误：`AwaitCrewAnswers` 每次 `at_least(1)` 都自循环，并把结果累积进 Attribute `crew-outcomes`。这比 `forBranches(round, 2)` 啰嗦。
- 没有失败项。
- rubric 没覆盖：仲裁式取消比 winner 自己取消晚一跳，"立即结束"在这里只差毫秒级。

10/10
