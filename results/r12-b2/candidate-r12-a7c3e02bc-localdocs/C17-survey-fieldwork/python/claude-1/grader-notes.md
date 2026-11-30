# 950a2fc5 C17-survey-fieldwork 评分笔记

- 整体质量较好：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 就是 fieldwork number。设了 30 天 Flow timeout（HANDLER 加 `force_complete`）。结果靠 Channel 推送，加上每小时一次的 reconcile 读子 Flow 的终态。快速 study 先提交 STOPPING 再调用 `stop_flow`。全程没有声明 lock，persistence schema 完整。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 1）：`fieldwork_number` 是 `fieldwork-{study}-{panel}` 直接拼接（`models.py:79-80`），Request ID 是 `study-start-{number}`（`flows.py:200`）。两者都不能唯一对应完整请求，例如 study `S-1` 加 panel `2-A` 和 study `S-1-2` 加 panel `A` 会得到同一个 Flow ID 和 Request ID。这时 `ignore_already_started=True` 直接返回另一个 study 的 run，不会抛 `FlowAlreadyStartedError`，所以 `FW_PANEL`/`FW_STUDY` 身份校验根本不会执行，那个 run 被记成 RUNNING。如果这是快速 study，`StopRemaining` 会停掉别人的 fieldwork。参考答案在 `survey_models.py:225` 加了长度前缀，就是为了防这个。按评分要求，这个缺陷只在 item 1 扣分，item 6 不重复扣。
- item 5：部分准入的处理（`ended >= ceil(n/2) or running == 0`）、去重计数和 reconcile 都正确。问题是没有任何 fieldwork 被准入时，study 仍然进入 `CollectEndings` 去等 Channel 消息或 1 小时的 Timer（`flows.py:212`, `221-225`），要一小时后才关闭，不是 rubric 要求的立即关闭。
- rubric 没覆盖到的问题：`fieldwork_start_options` 对所有启动都用 `IdReusePolicy.DISALLOW`，而且注释写明团队的启动也走这里，所以在这个设计里 fieldwork 团队不能用同一个 fieldwork number 重试。rubric 不要求重开路径，所以不扣分。另外 Channel 消息和 Timer 同时满足时只处理 Timer 分支，但 any_of 只消费获胜的 Condition，所以消息不会丢。
- rubric 没覆盖到的优点：`StopRemaining` 停止后会再读 `FW_OUTCOME`，自己结束的 fieldwork 会记为 ended，不会误记成 stopped。`ReportEnded` 在 study 已关闭时会吞掉 RPC 错误。
- 能避免失败的 skill 指引：item 1 对应 `flow.md#child-jobs-with-their-own-identity`，它要求子任务的业务 ID 和 Request ID 无歧义地绑定完整请求，只有持久化的业务身份匹配时才认领已有的 run。item 5 对应 quorum 规则：需要数量为 `min(ceil(n/2), admitted)`，admitted 为 0 时启动后直接进入关闭 Step。

7/9
