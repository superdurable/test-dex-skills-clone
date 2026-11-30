# 375d8ddb / C13-archive-digitization 评分笔记

- 整体质量高：`StartLanes` 用 `goToMany` 同时启动 `OcrBox` 和 `ColorBox` 两条独立 lane，每次 Execute 只处理一个 box 并 `goTo` 自身；1 分钟间隔是 WaitFor 里的 durable `Timer`；stop RPC 只写 `stop-requested` Attribute，每个 lane 在下一个 box 的 Execute 开始、调用服务之前检查，然后 `gracefulComplete`，两条 lane 都结束后 run 才结束。
- 服务调用都在 Execute 里，reference 为 `<collectionId>:<kind>:<box>`（Flow ID 就是 collectionId），`services-log` 里 8 次请求都只 apply 了一次，没有重复。box 2 在 box 1 完成约 1 分钟后才发出，符合暂停要求。
- 时间预算正确：method timeout 和 heartbeat timeout 都是 60 分钟，retry 总时长 24h（有上限），`context.cancellationSignal` 传给了 `node:http` 请求；还特意避开了 fetch 的 5 分钟 headers timeout。
- 最严重的 Dex 规则问题：FDG 写法。决策藏在共享 helper `runBox` 里返回，Execute 还把 `this` 作为参数传进去（`flow.ts:104-106,131-133`）。`dexcli visualize` 报 6 个 blocking error（`hidden_dex_decision`、`dynamic_class`），Flow 图无法生成。skills `fdg-authoring.md` 的 "Return Dex decisions directly from Step methods" 规则若被遵守即可避免。
- 客观结果说明：job.json 里 visualize 为 `error`，原因是 harness 缓存的 `/tmp/dexskills-typescript-5.9.3` 缺 package.json（harness 自身问题）；我在 scratchpad 里装了 typescript@5.9.3 重跑，结果是 fail（上述 diagnostics），所以 score.json 记为 `fail`。没有改动工作区。
- rubric 漏掉的点（坏）：rubric 不看 visualize/FDG 规则，这个解法 11 项全过但 Flow 图不可视化。
- rubric 漏掉的点（中性）：Execute 重试时会先再检查 stop；如果 Worker 在 box 调用途中崩溃，而 stop 在此期间提交，重试会直接停下，不会用同一 reference 把这个 box 完成，`boxesDone` 也不计这个 box。这个边界与 rubric 第 5 项接受的边界接近，没有扣分。
- 额外设计（好）：`ExecuteFailure.proceedTo(OcrFailed/ColorFailed)` 在重试用尽后把 lane 记为 stopped 并 graceful 结束，不会让另一条 lane 失败；永久 4xx 也按 stopped 处理。
- 小问题：`package.json` 用 `^` 范围（`@superdurable/dex ^1.45.16`、`typescript ^7.0.2`），没有锁定精确版本；有 package-lock，不影响评分。

11/11
