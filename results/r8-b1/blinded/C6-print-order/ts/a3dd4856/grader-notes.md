# C6-print-order / a3dd4856 评分备注

- 总体质量高：采用参考答案同款 Join 设计（DispatchPhotos fork + goToMany → RenderPhoto 各分支 endBranch → PackOrder forAllBranches），compile 和 visualize 均通过。
- 重试设计到位：RenderPhoto 设 1 小时 executeRetry、10 分钟 method/heartbeat 超时，并用 ExecuteFailure.proceedTo(ReportRenderFailure) 让耗尽重试的分支仍上报一次结果，其他照片不受影响。
- 状态用 orderState Attribute（rendering/ready/failed），ready 时把摘要和状态一起写入并作为完成输出；Worker 开 201 个并发槽以支撑 200 张同时渲染，超出 rubric 要求。
- 最严重的 Dex 规则问题：无硬性违规。轻微点是 RenderPhoto.execute 用 Date.now() 与 context.firstAttemptAt+1h 自算剩余预算（print-order-flow.ts:155）；skill（typescript/primitives.md）推荐用 context.deadline 计算调用超时，自算属冗余但不影响确定性（Dex 不重放 Execute，且只是对比已存截止时间）。
- controller 只读 Attribute，未用 describe/waitForResult；rubric 允许。getOrder 在 Attribute 未写入时默认返回 rendering（controller.ts:59），若 Flow 在首个 Step 前就失败会误报，属小瑕疵。
- rubric 未覆盖的：失败语义（任一照片耗尽重试则整单 forceFail、无摘要）是合理的自定业务决定，README 有说明；PackOrder 对分支结果做覆盖校验是加分项。
- 无失败项，无需额外 skill 指引。
- 11/11
