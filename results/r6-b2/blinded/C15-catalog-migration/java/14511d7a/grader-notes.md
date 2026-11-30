# C15 catalog migration / run 14511d7a 评分备注

- 总体质量高：BeginMigration 用 `goToMany` 同时启动 reader 与 writer；reader 每次 Execute 读一页、cursor 放在 `StepInput`、超时与 heartbeatTimeout 都是 3 分钟；writer 用 `pages.forOne()` 单消费者按序写，最后一页的 `last=true` 作为结束标记，writer 消费到它才 `gracefulComplete`，reader `deadEnd`。compile 与 visualize 均通过（2 个 `start_input_unresolved` warning，仅因 DTO 在另一文件）。
- 未发现严重的 Dex 规则违反。
- rubric 未覆盖的优点：writer 用 heartbeat 值做页内断点续写（`getLastHeartbeatValue`），重试时从断点继续；执行失败转到 `MarkMigrationFailed` 并 `forceFail`，状态 Attribute 对图书馆员可见；controller 用 requestId + ignoreAlreadyStarted 使重复启动无害。
- rubric 未覆盖的小问题：
  - writer 在完成时读取 reader 分支写的 `records-read` Attribute（MigrationFlow.java:161）。因为 reader 在发布最后一页的同一次提交中更新该值，结果正确，但跨分支读 Attribute 不如参考答案把总数放进结束标记稳妥。
  - `requestId(flowId + "-start")` 固定不变，配合 `ALLOW_IF_PREVIOUS_FAILED`，失败后重新启动可能被同一 requestId 去重，README 宣称的“失败后可重启”未必成立（未验证）。
  - writer 每 25 条写入发一次 heartbeat，heartbeatTimeout 2 分钟；若真实 catalog 写入较慢（每条接近 5 秒），可能误判超时。
  - `DexRuntime` 类名和泛名 DTO `StepInput` 不符合仓库命名偏好，但不属于 Flow/Step 类型，不扣分。
- 容量（2 百万条在 Channel 中积压可能超过 `maxFlowStateBytes`）按 rubric 不计分，解答也未提及。
- 相关 skill 指引：`references/core/step.md` 关于 heartbeat 值作为重试断点的说明已被正确运用；若参照 drain-internal-channels pattern 把读取总数放进结束标记，可避免跨分支读 Attribute。

9/9
