# C19 b61f1035 评分说明

- 整体质量较高：GradingFlow 为每张答卷的顶层 Flow（Flow ID 为 grading number），SessionFlow 用 10 个 TakeSheet slot 限流，两个 intake Channel 合计 2,000，`Tally` 计数在 TakeSheet/RecordResult 中共用 `TALLY` 锁，归零时 `force_complete_if_channels_empty` 带 fallback，结束规则正确。真实调用 scoring 服务 125 次，无重复 apply。
- 最严重的问题（item 2）：首批答卷超过 2,000 时，controller 不在启动前检查，`OpenSession` 把多出的答卷静默丢弃，只记在 `refused-at-start` 计数里（`marking/flows.py:236-242`），`start_session` 仍返回 True，扫描站不知道哪些答卷被拒，这些答卷既不评分也没被告知重发。skill 的 short-lived parent 骨架写明 "Check the start batch against the limit at the start boundary"，照做即可避免。
- item 4 判为通过：`send_sheets` 不加锁，硬上限来自 Server 的每 Channel 1000 条 pending message 限制（超出时整个 publication 以 RESOURCE_EXHAUSTED 失败，controller 重试后报 full）。这是原子的等价机制，但把业务上限绑定在 `limits.maxChannelMessages` 的默认值上；若部署调高此限制，上限会被并发突破。代码常量 `CHANNEL_LIMIT=1000` 与部署配置之间没有校验。
- rubric 未覆盖的问题：`dexcli visualize` 失败，五个 Step 都缺 `# dex:group` 和 `# dex:explanation` 指令（Python 参考 "Dex Web metadata" 一节有明确示例）。
- rubric 未覆盖的问题：`ClientHolder` 在构造后再赋值 client（`marking/app.py:22-28`），不符合 skill 中 "Client injected through the Flow constructor" 的做法，属于构造后注入。
- rubric 未覆盖的设计点：GradeSheet 在一个 Execute 中长时间 long-poll `wait_for_flow` 并心跳（属于 skill 认可的 long-running Execute polling 形态），每个 slot 占用一个 Worker 执行槽最长约一小时；skill 推荐的 report RPC + reconcile Timer 形态更省 Worker。
- 优点：ScoreSheet 在调用期间每 30 秒心跳、观察取消并取消 httpx 任务、设置 75 分钟客户端超时，时间预算处理完整；4xx 用 `force_fail` 区分永久失败并计入 failed；intake 用 `OPENED` 门控保证开启前的发送被拒而不会丢失。

9/10
