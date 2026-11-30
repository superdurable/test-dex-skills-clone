# C6-print-order / 4dd303cc 评分备注

- 整体质量高：`StartRendering` 用 Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，分支只带自己的 photo 和 round；`PackOrder` 用 `forAllBranches` 等全部分支，由 `branchResults` 组装 summary 并 `gracefulComplete`；render 调用在 Execute 里，调用的是提供的服务，没有自写 stand-in。
- 时间预算正确：`heartbeatTimeoutMs` 6 min、`executeMethodTimeoutMs` 5.5 min（都是整秒，都大于 5 min），`executeRetry.totalDurationMs` 1 h，`fetch` 传入 `context.cancellationSignal`；耗尽后走 `ExecuteFailure.proceedTo(RenderFailed)`，写 status=failed 并 `forceFail`，失败路径完整。
- 没有发现违反 Dex 规则的问题。服务日志：503 后只重试失败的那张照片（P-2、P-3），没有任何 key 被应用两次。
- 客观项：compile pass；visualize 被 harness 报 error。我在 scratchpad 副本上复现：原因是 `devDependencies` 写了 `typescript ^7.0.2`，analyzer 读不到 TS 7 的 JS API（`Cannot read properties of undefined (reading 'Latest')`）。用 typescript 5.9.3 跑同一份代码 `valid: true`，没有 diagnostics。所以这是工具链选型问题，不是 Flow 代码的问题。
- 次要风险（不计分）：1）Node `fetch`（undici）默认 `headersTimeout` 是 300 s，正好等于文档上限 5 min；一次接近 5 min 的健康 render 可能被客户端提前截断并重试，最好显式放宽。2）`PackOrder` 按 `photoId` 用 Map 去重，订单里有重复 photoId 时 `photoCount` 会小于照片数。3）`order-status` 在第一个 Step 运行后才写入，刚 start 时 GET 会短暂返回 404 "unknown order"。
- rubric 没覆盖的地方：第 5 项没有检查客户端库自带的超时（undici 300 s）是否和服务时长冲突；第 8 项只用 Attribute 也能通过，所以没有覆盖 describe 和 wait-for-result 这条路径。
- 对应的 skill 指导：visualize 失败本可以避免，只要 TypeScript 依赖用 SDK 和 analyzer 支持的版本（参考答案用 5.9.3）并在交付前本地跑一次 `dexcli visualize`。
- 结果：11/11
