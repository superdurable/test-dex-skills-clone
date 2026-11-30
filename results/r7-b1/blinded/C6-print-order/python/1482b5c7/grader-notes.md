# C6-print-order / 1482b5c7 评分说明

- 总体质量：高。设计与参考答案一致：`DispatchPhotos` 用 Join `fork` + `go_to_many` 按照片数派出 `RenderPhoto` 分支，`end_branch` 每张照片只报一次结果，`PackOrder` 用 `for_all_branches` 等待全部分支后由 `branch_results` 构造摘要并 `graceful_complete`，同一 Execute 里写 `packing-summary` Attribute。
- 重试与超时符合要求：`execute_retry` 总时长 1 小时，`execute_method_timeout` 10 分钟、`heartbeat_timeout` 11 分钟，避免了默认 1 分钟 heartbeat 杀掉几分钟的渲染。
- Controller：以订单号作 Flow ID，`request_id` 取输入的 SHA-256，配合 `ignore_already_started` 做幂等启动（SDK 1.45.17 `StartFlowOptions` 已核对存在）；用 Attribute + `describe_flow` 读状态，`wait_for_flow` 后读摘要。客观检查 compile、visualize 均 pass。
- 最严重的 Dex 规则问题：无实质违规。小问题：`DispatchPhotos.execute` 对非法输入抛 `ValueError`，会按默认 Execute 重试反复失败而不是立即失败（controller 已先校验，影响有限）；`RenderPhoto.execute` 是 `async def` 却同步调用 `render_photo`，换成真实的几分钟阻塞调用会占住 event loop。
- rubric 未覆盖的地方：好的方面有输入校验、幂等 key 传给外部调用、README 记录了本地 200 张照片的实测；不足是 `RenderResult` 冗余带了整个 `Photo`（有界，可接受），Flow 失败时状态直接显示为 `failed`，没有业务化映射。
- 相关 skill 指引：`dex-app-builder/references/backend-implementation.md` 第 145-149 行要求确定性的不可重试条件用普通 decision 转到失败 Step（或 force-fail），不要抛错让整个重试预算反复执行；遵守即可避免输入校验的小问题。async 阻塞调用一项在基线 skills 中未找到明确规则。

rubric: 11/11
