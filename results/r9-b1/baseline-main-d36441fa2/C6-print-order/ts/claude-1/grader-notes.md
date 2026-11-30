# C6-print-order / 4b9bc839 评分笔记

- 整体质量高：`PrintOrderFlow` 用 Join `fork` + `goToMany` 为每张照片启动一个 `RenderPhoto` 分支，`AssemblePackingSummary` 用 `forAllBranches(round)` 等待全部分支，结果作为 run output 和 `packingSummary` Attribute 同时给出；编译和 `dexcli visualize` 都通过。
- 重试设计到位：`executeRetry` 总时长 1 小时，method/heartbeat timeout 15 分钟（避开默认 1 分钟 heartbeat 的坑），并传入稳定的幂等键 `flowId:photo-index`。
- 失败路径：`ExecuteFailure.proceedTo(FailOrder)` 在照片重试耗尽后把状态设为 `failed` 并 `forceFail`，订单不会误报 ready，也不会让 Join 永远等不到分支；这是 rubric 没要求但有价值的加分项。
- 没有发现 Dex 规则违规。
- 小问题（不扣分）：汇总从每张照片单独一个 key 的 `photoResults` AttributeMap 读取，而不是 `renderDone.branchResults(round)`；Join 只带回 index，结果被多存了一份。由于每个分支写自己的 key、写入只随 Execute 结果提交，"exactly once" 仍成立，但 skill `core/patterns.md` 的 Await parallel Steps 骨架（`gracefulComplete(combine(Completed.branchResults(round)))`）更简单，也不需要额外的 AttributeMap 和 `executeLoadAttributeMaps`。
- 小问题：`readOrder` 把缺失的状态当作 `rendering`；Flow 不存在时 `getAttributes` 抛 `FlowNotFoundError`，controller 没处理，最小 controller 可以接受。
- rubric 遗漏：没有检查分支失败路径（重试耗尽时订单是否卡在等待中），本解答正确处理了；也没有检查 method/heartbeat timeout 是否适配分钟级渲染。
- 11/11
