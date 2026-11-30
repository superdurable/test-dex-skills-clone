# C6-print-order / 5bcff185 评分笔记

- 总体质量高：`StartRendering` 用 Join `fork` + `goToMany` 每张照片一个 `RenderOnePhoto` 分支，`PackOrder` 用 `forAllBranches` 等待并从 `branchResults` 生成 packing summary，分支输入只有 `{photo, round}`，重试策略 1 小时、方法和心跳超时 20 分钟，状态与 summary 用 Attribute 暴露，controller 用 `print-order-<orderId>` 启动、批量 `getAttributes` 读取、`waitForFlow` 等待。与参考设计基本一致。
- 编译通过，但 `dexcli visualize` 失败（3 个 error）：`RenderOnePhoto` 把注入的函数放在字段 `renderPhoto` 上并以 `this.renderPhoto(...)` 调用（src/order-flow.ts:54,67），触发 `dynamic_class`；`StartRendering` 和 `RenderOnePhoto` 共用 `group-id:render` 却用了不同的 `group-label`（"Start rendering" 与 "Render photos"，src/order-flow.ts:28,50），触发 `v2_step_group`。这是最严重的 Dex 规则问题：Flow 无法在 Dex Web 中可视化。
- 遵循 skills 中 typescript.md "Dex Web and the FDG analyzer" 一节（避免动态访问 Step 字段、每个 group 使用一致的标签，并跑一次 `dexcli visualize`）即可避免；参考答案把依赖做成带 `render` 方法的服务对象。
- 设计取舍（rubric 未覆盖）：重试 1 小时耗尽后，分支进入 `RecordRenderFailure` -> `AwaitPhotoRetry`，等待员工调用 `retryPhoto` RPC，订单一直保持 rendering。这符合"所有照片渲染完才 ready"，也满足 patterns.md"每个分支在每条退出路径上恰好报告一次"（恢复路径最终回到同一个 `endBranch`），但新增了题目没有要求的用户操作，且无人处理时 Flow 会无限等待。
- 小问题：`retryPhoto` RPC 先读 `photoStates` 再 publish，未加锁，两次并发调用可能在该照片的 `photoRetry` 队列中留下多余消息，导致之后再次失败时被自动多重试一次（不会产生重复结果）。`getPhotoStates` 用只读 RPC 读整个 AttributeMap，符合 client.md 的规则。
- rubric 未覆盖的优点：controller 校验 1 到 200 张和照片 ID 唯一；start 带 `requestId` 与 `ignoreAlreadyStarted`，重复提交可以安全附着；渲染调用传入幂等键 `${flowId}:${photoId}` 和 `cancellationSignal`。
- rubric 未覆盖的缺点：visualize 失败不在评分项内；summary 中照片按完成顺序排列（README 已说明）。

rubric_passed/rubric_total: 11/11
