# a434e56c (Rust) 评分笔记

- 骨架正确且精简：first-win 加 sibling cancel、失败路由、Join fork 加 `for_branches(2)` 加 sibling cancel、稳定 reference，与参考设计一致。但 fake 都是同步函数，拿不到取消信号，也没有 heartbeat 设计。Cargo 锁定的 `dex-sdk =1.44.0` 比当前发布版旧（不计分）。
- 最严重的问题：provider（几分钟）和站点（几秒到几分钟）的调用都不发 heartbeat，heartbeat timeout 用默认的 1 分钟。按 core/step.md:165-166，Dex 会把静默超过 1 分钟的 attempt 判失败，于是慢 provider 3 次都失败、被放弃；慢站点按默认重试一直重来，永远答不上。
- `geocode` 和 `roster` 不接收取消信号，被取消的查询和站点请求关闭不了（rubric 明确要求"把信号传给 fake 就够了"）。
- 失败项原因分类：
  - 第 1 项：`agent-slip`。rust/error-handling.md:110-116 要求检查 `context.is_cancelled()`；core/step.md:96 写明取消是协作式的。
  - 第 5 项：`agent-slip`。依据同上，站点请求没有拿到取消信号。
  - 第 10 项：`agent-slip`。core/step.md:165 写明默认 heartbeat timeout 很短，静默的 provider 调用要调高。（Step 名 `Start`/`Choose` 偏泛，但 skill 只对 Flow type 要求领域命名，所以不作为失败依据。）
- 遵循 core/step.md 的 "Heartbeats and checkpoints" 和 rust/error-handling.md 的 Cancellation 小节，就能避免这 3 项失败。

7/10
