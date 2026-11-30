# 7d178eb3 / C6-print-order 评分笔记

- 总体质量高：采用 Await Parallel Steps 方案（Join `renderCompleted` + `fork`/`endBranch`/`forAllBranches`），与参考答案同构；compile 和 `dexcli visualize` 均通过、无诊断。
- 每张照片一个 `RenderPhoto` 分支，分支输入只有 `{photo, lineNumber, round}`；重试策略 1 小时总时长、10 分钟 method/heartbeat timeout，渲染在 Execute 里跑，符合"几分钟一张、重试一小时"。
- 比 rubric 要求多做了失败路由：`ExecuteFailure.proceedTo(RecordRenderFailure)` 让耗尽重试的照片也结束分支，其他照片不被拖住，`PackPrintOrder` 汇总后写 `failed` 状态并 `forceFail`。这符合 skills 里"只记录故障的 Step 放在 Execute failure route"的指导。
- 状态读取用 `orderState` Attribute（startFlow 时用 `InitialAttribute` 设为 `rendering`，Pack 时写 `ready` + summary），控制器用 `client.getAttributes` 读取；没有用 describe 或 wait-for-result，但 rubric 明确允许 Attribute 读取。
- 启动用 `requestId`（订单内容哈希）+ `IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted`，重复提交安全，属于 rubric 未覆盖的加分点。
- 没有发现 Dex 规则违规：无时钟、无随机、无并发 read-modify-write，Join 已声明在 persistence schema。
- rubric 未覆盖的小问题：控制器在 Flow 尚未写入 Attribute 前不会遇到空值（有 InitialAttribute），但若订单失败，控制器只返回 Attribute 内容，不会报告 run 的失败状态本身；影响很小。
- 11/11
