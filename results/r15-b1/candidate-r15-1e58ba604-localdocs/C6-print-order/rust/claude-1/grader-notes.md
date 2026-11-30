# aedb8c0a C6-print-order 评分说明

- 整体质量高：`PrepareOrder` 用 Join `fork` 给每张照片一个 `RenderPhoto` 分支，`AwaitPhotos` 用 `for_all_branches` 等全部分支，`branch_results` 汇总后 `graceful_complete`，与参考设计一致。
- render 调用在 Execute 中调用提供的服务（ureq POST `/render/photos`），未自写替身；method timeout 6 min、heartbeat timeout 7 min 覆盖 5 分钟静默调用，retry 总时长 1 小时，失败路由 `RecordRenderFailure` 仍为该分支 `end_branch` 一次。ureq 设置了 330 s 客户端超时（Rust 阻塞 I/O 场景推荐项已满足）。
- services 日志：203 次 applied、2 次 unavailable 重试后成功，`applied_more_than_once` 和 `several_references` 均为空。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，4 个 Step（`PrepareOrder`、`RenderPhoto`、`RecordRenderFailure`、`AwaitPhotos`）都缺 `// dex:group` 和 `// dex:explanation` 指令（8 个 error）。rubric 未计分此项。遵循 `dex-app-builder/references/rust/rust.md` 的 "Dex Web metadata" 一节及其自检清单（第 300 行）即可避免。
- rubric 未覆盖的好点：4xx（非 408/429）视为永久拒绝立即记失败，不浪费一小时重试；启动用 `request_id` + `ignore_already_started` 防重复提交；Worker `max_concurrent_tasks(256)` 覆盖 200 个并行分支。
- rubric 未覆盖的小问题：有照片最终失败时订单 `force_fail` 且不产出部分 packing summary（符合 "ready only when every photo is rendered"，但员工看不到失败明细，只能看 status=failed）；render URL 放在全局 `OnceLock` 中做配置，偏离构造注入风格；`GetOrderState` RPC 定义了但 controller 未使用。
- `ignore_already_started(true)` 与匹配 `FlowAlreadyStarted` 的分支语义重复，无害。

11/11
