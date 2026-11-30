# C16 water-meter-bursts / 8c55b252 评分笔记

- 整体质量高：每个 meter 一个 Flow ID（`meter-<id>`），单一消费者 `NextReading`（`for_one`），`CheckLeak` 用 `force_complete_if_channels_empty` 原子收尾并回到 `NextReading`，安静的 meter 没有任何运行中的 run、Timer 或等待。
- Controller 采用 start-first 顺序（与 skill「Drain an external Channel」伪代码一致），而 rubric 写的是 RPC-first。按评分规则 2 判为等价：start 带 `request_id=start:<meter>:<seq>` + `ignore_already_started=True` + `ALLOW_IF_NOT_RUNNING`；SDK `flow_options.py` 确认 ignore 只对匹配的 request ID 生效，因此其他读数在运行中会得到 `FlowAlreadyStartedError` 并转去 publish，run 关闭时 `FlowNotActiveOrNotFoundError`/`FlowClosingError` 触发重新 start，不丢读数。
- 两次服务调用都在 Execute（`AddConsumption` -> `CheckLeak` 两个 Step），消费调用传 meter ID + sequence 作为 reference；RPC 只 publish，不写 Attribute。
- 去重有三层：消费服务按 reference 幂等、run 内 `seen-sequences` 跳过、RPC `request_id=publish:<key>`。
- 进度：`handled-count` Attribute 由 `CheckLeak` 写，Client 用 `get_attributes` 读取。
- 没有发现 Dex 规则违规。
- rubric 未覆盖的点：(1) 正面：controller 有界重试并在失败时明确返回「未确认，gateway 需重发」，符合 skill；(2) 小问题：没有 pyproject.toml/requirements.txt 固定 `dex-python-sdk` 版本，只在 README 中写了 1.45.17；leak 检查结果被忽略（题目未要求后续动作）；RPC 没有校验输入（rubric 不计分）；`seen-sequences` 是 list Attribute，最多 1000 条，run 短时可接受。
- 失败项：无，因此不需要额外的 skill 指引。
- rubric_passed/rubric_total = 8/8
