# 90285e36 (Python) 评分笔记

- 结构贴近参考答案：10 条 `TakeSheet` 车道，`ACTIVE` 计数器由 `TakeSheet` 和 `FinishSheet` 在同一把锁下加减，归零时用 `force_complete_if_channels_empty`。提交 RPC 锁 `WAITING` 计数器做 2000 上限。
- 阅卷是顶层 `GradingJob`，由 `GradeSheet` 在 Execute 里启动并用 `wait_for_flow` 长轮询加心跳等待，属于 rubric 允许的设计；不过一个 Worker 任务最多占用 1 小时，不如回调或 SubFlow 那样持久。
- 客观检查：`dexcli visualize` 失败（`multiple_flows`），因为两个 Flow 写在同一个 `marking.py` 里；不属于 rubric 条目。
- 风险（不计分）：阅卷任务没有正常完成时，`GradeSheet` 直接抛 `RuntimeError`，而且没有失败路由；如果评分服务真的失败，`ACTIVE` 永远不会减到 0，会话无法结束。固定返回值的桩让这条路走不到，属于 rubric 的覆盖缺口。
- 已核对：SDK 1.45.16 读取未设置的 int Attribute 返回 0（`_invocation_context.py:373-374`），所以计数器读取没有问题。
- 9/9
