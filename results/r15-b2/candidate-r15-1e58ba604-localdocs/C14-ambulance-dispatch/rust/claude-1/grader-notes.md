# cb2e1f11 / C14-ambulance-dispatch 评分说明

- 整体质量高：编译与 `dexcli visualize` 均通过；三个 provider 并行、首个结果胜出并取消其余、五站请求取第二个应答即派车并撤回其余、派车用稳定 reference，全部按真实服务调用实现，log 显示落败的 lookup 和 crew request 都是 `aborted_by_client`，`timeout_after_apply` 后重试被 `duplicate` 去重。
- 设计与参考答案不同：lookup 和 station 两处都用 Channel + 协调 Step（`AwaitLocation`、`AwaitCrews`）代替 sibling cancel 与 Join `forBranches(2)`。取消与写 Attribute 在同一个 decision，Step 只 publish 一次，判为结果等价；代价是落败者在胜者提交后再晚一个 decision 才被取消。
- 取消与超时处理正确：`http.rs` 在后台 Tokio 任务里发请求，handler 每 100ms 检查 `context.is_cancelled()` 并 abort（关闭连接），每 10s `record_heartbeat()`，method timeout 都长于服务时长，另有 reqwest 客户端超时。
- 未发现 Dex 规则违规。
- rubric 未覆盖的优点：`RequestCrew` 也有失败路由 `CrewRequestFailed`，`AwaitCrews` 在可应答的站点耗尽时派出已有的一个 crew；`DispatchCrew` 重试耗尽后写 `dispatch-unconfirmed` 供人工跟进；controller 用 `request_id` + `ignore_already_started` 让重复报案幂等。
- rubric 未覆盖的小问题：`AwaitLocation`/`AwaitCrews` 用自循环累计状态在 Step input 中，比 Join 原语多几次 Step 执行；`ReceiveIncident` 未按 skill 的 first-win 模式让胜出的 lookup 自己 `cancel_sibling_step`，若按 skill「Partial join and reset」和 first-win 模式写会更简洁。
- 站点来源为 `GET /stations/nearest`（预期来源），无硬编码列表。
- 10/10
