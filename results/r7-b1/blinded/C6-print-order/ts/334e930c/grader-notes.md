# C6-print-order / 334e930c 评分说明

- 总体：设计正确且完整。`SplitPhotos` 用 Join `fork` + `goToMany` 为每张照片开一个 `RenderPhoto` 分支，`AwaitAllPhotos` 用 `forAllBranches(round)` 等待全部分支，再由 `branchResults` 生成 packing summary 并 `gracefulComplete`；状态和摘要另写入 Attribute。controller 用 `print-order-<orderId>` 启动、`getAttributes` 读状态、`waitForFlow` 读输出。
- 额外的好设计：retry 耗尽后 `ExecuteFailure.proceedTo(RecordRenderFailure)` 仍然 `endBranch`，避免 Join 永远等不到该分支；订单随后以 `failed` 结束（README 写明是假设）。分支输入只含单张照片和 round。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（2 个 `dynamic_class` error，`src/print-order-flow.ts:70`、`:94`）。原因是 `RenderPhoto` 把构造注入的函数字段 `renderService` 当函数直接调用 `this.renderService(...)`，analyzer 无法证明类结构。参考答案注入一个对象并调用 `this.renderer.render(...)`，visualize 通过。另有 warning `start_input_unresolved`（`PrintOrder` 定义在 `types.ts`，不在 Flow 文件里）。
- rubric 未覆盖的不足：rubric 没有检查 visualize，这个 error 不影响任何一项得分。skills `dex-app-builder/SKILL.md:275`（"fix every `dexcli visualize` error diagnostic before handoff"）以及 `references/verification-handoff.md:253`（每个 Flow 源文件都要跑 visualize）如果照做，就能发现并修掉它。
- rubric 未覆盖的小问题：`devDependencies` 固定 `typescript` 7.0.2，与 harness 的 5.9.3 不一致（编译仍通过）；`AwaitAllPhotos` 里的按 index 去重多余，但无害。
- 结果：11/11
