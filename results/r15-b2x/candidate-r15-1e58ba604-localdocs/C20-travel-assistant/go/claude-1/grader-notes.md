# d67c75a6 / C20-travel-assistant 评分笔记

- 总体质量高：手写 `TravelConversationFlow`，模型调用与提交拆成 `callModel`(无锁、可取消)和 `commitModelResult`(持锁)，Stop、审批、写工具的状态机清楚，`turn-state` 的写者都持同一把锁；调用真实提供的服务，日志里 timeout_after_apply 之后只出现同 reference 的 duplicate，无重复扣款。
- 最严重的 Dex 规则问题(不致命)：`callModel` 和 `summarize` 在 Execute 里通过 Worker 自己的 `dex.Client.GetAttributes` 读消息(flow.go:113-137)，绕过 Step 快照和 StepOptions 的 AttributeMap 加载；因为消息只追加，结果正确，但不是技能推荐的"按选项加载 map 实例"的做法。
- 历史用"每条消息一个 AttributeMap 实例"代替分块 AttributeMap，分页按已知 key 读取，读取量有界；但从不归档或删除，长期依赖 64 MiB 活跃状态预算(README 已承认)，技能的 Sequentially chunked AttributeMap 要求长寿 Flow 限制总量。
- 审批用一个共享 Channel 加 RequestID 校验，而不是按调用 ID 的 ChannelMap；依赖"一次只等一个审批"和对陈旧消息的丢弃(flow.go:539)才安全，是正确但更脆弱的设计。
- rubric 未覆盖的问题：`dexcli visualize` 失败(43 个错误：缺少 dex:group/dex:explanation、资源声明在 types.go、RPC 在 rpcs.go、缺 GetDexDisplay/GetDexSummary)，按 FDG 2.0 编写规则(fdg-authoring.md)即可避免；本用例不计分。
- rubric 未覆盖的好处：审批带参数 hash 校验，写工具 4xx 当作未执行，Stream 带 attempt 标记便于区分重试。
- 若遵循技能的 Sequentially chunked AttributeMap 模式(含总量上限与归档)和 per-movement Step 加载选项，可避免上面两点隐患。

rubric_passed/rubric_total = 10/10
