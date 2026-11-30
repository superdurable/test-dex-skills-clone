# cd1ad526 (TypeScript) 评分笔记

- 整体质量高，结构与参考设计几乎一致：first-win 加 `withCancelingSiblingSteps`、失败路由、Join fork 加 `forBranches(2)` 加 sibling cancel、稳定 reference、`cancellationSignal` 和调用级 `AbortSignal.timeout` 一起传给 fake。
- 唯一的问题：provider（几分钟）和站点调用都静默，却用默认 1 分钟 heartbeat timeout，也不发 heartbeat。调用自己的 290 s 超时形同虚设，慢的 provider 每次 attempt 都会在 1 分钟时被判失败。
- 位置和 provider 写在 FindStations 里，不在赢家的提交中；因为只有赢家的决策会启动 FindStations，保证相同，判通过。
- rubric 没覆盖到的：Step 方法没有声明 inputCodec，依赖 SDK 默认的 JSON codec，可以接受；代码排版很密，可读性一般。
- 失败项原因分类：
  - 第 10 项：`agent-slip`。core/step.md:165 写明默认 heartbeat timeout 很短，静默的 provider 调用要调到至少 method timeout；TS SDK 的 `heartbeatTimeoutMs` 文档也写了 "defaults to one minute"。
- 遵循 core/step.md 的 "Heartbeats and checkpoints"，设置 `heartbeatTimeoutMs`，就能避免这个失败。

9/10
