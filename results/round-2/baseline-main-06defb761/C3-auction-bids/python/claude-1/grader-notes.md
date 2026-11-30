# a6b36c70 评分笔记

- 整体质量：较好。inbound event loop 完整：RPC 校验后无锁 publish；单 Step 用 AnyOf(bids, close, Timer) 循环；50 条分块并删除窗口外的整块；结束时 force_complete_if_channels_empty 排空；到期时若有 bid 抢到就重开计时。金额用 Decimal 解析成 cents，处理细致。
- 最严重的 Dex 规则问题：Step 与读页 RPC 都加载整张 AttributeMap（flow.py:156, 268）。Step 还靠 get_all_instance_keys 枚举删除（flow.py:226）。违反 skills `core/step.md:183` 与 `core/attribute.md:32`“key 已知时选择精确 instance”。被删的 key 可由序号算出，不需要枚举。
- 修法：用固定 `current` instance 或 tail Attribute 加 `execute_load_attribute_map_instances`；读页用 `RPCInvokeOptions(load_attribute_map_instances=...)` 或 Client 精确读取（`python/patterns.md:31`）。
- 客观结果：compile pass；visualize fail，5 个 error。`go_to(self, ...)` 与 `StepMovement.of(self, ...)` 产生 4 个 unknown_step_target（flow.py:191-209），通过构造参数注入的 AcceptBids 产生 1 个 dynamic_class（flow.py:149）。运行时 SDK 接受已注册实例，但 FDG 无法分析。应写 `go_to(AcceptBids, ...)` 并用模块常量。rubric 不计分。
- rubric 未覆盖：STATUS 暂标 UNSOLD 期间新 bid 会被 RPC 拒绝（flow.py:256）；收尾阶段属可接受语义。
- 14/16
