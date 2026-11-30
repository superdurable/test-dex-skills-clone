# 0e5e76f8 / C3-auction-bids 评分笔记

- 整体质量高：`placeBid` 无锁校验后发布到 Channel，`CollectBids` 是唯一消费者和唯一写入者，50 条一块的 AttributeMap 只加载当前块和下一块，保留最新 41 块并删除更旧的块，30 天 Timer 每轮重新注册，Client 读取分页和状态。
- 与参考答案不同的机制：bid 和 end 共用一个 Channel（`lot-commands`）靠 Channel 顺序保证"结束前的出价照样算数"，结束时用 `forceCompleteIfChannelsEmpty` 加 draining 回环；Timer 胜出用"批次为空"判定而非 `HasTimerFired`，`ExpireLot` 在 `lotStatus` 锁下复查 Channel 并有 `ResumeBidding` 兜底。保证与 rubric 要求等价，均判通过。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（job.json 记为 harness `error`；我在 scratchpad 副本中用 typescript@5.9.3 复跑，得到 11 个阻塞诊断）：`collectMove()` 辅助函数构造 movement 导致 `dynamic_step_target`（lot-flow.ts:99,113,128），WaitFor 中的 `messages` 变量导致 `dynamic_wait_condition`（63,64），三个 Step 都缺 `dex:group`/`dex:explanation`。skills（dex-app-builder SKILL.md "fix every `dexcli visualize` error diagnostic before handoff"、references/fdg-authoring.md）要求交付前修完，按此做就能避免。
- rubric 未覆盖的问题：`endAuction` 与 bid 共用 1000 条上限的 Channel，队列满时 end 发布会失败且 controller 只对锁冲突重试；`ExpireLot` 先写 `unsold` 再被 `ResumeBidding` 改回 `open` 时状态会短暂显示 unsold；`lot-status` 在 RPC 里置为 `ended`，而剩余出价尚在 draining。
- rubric 未覆盖的优点：controller 区分 `FlowClosingError`/`FlowNotActiveOrNotFoundError` 返回"lot has ended"，对 RESOURCE_EXHAUSTED 做有界退避；demo 覆盖并发 230 条出价、分页、卖家结束和超时流拍。
- 第 8 项的"最旧保留块"由 `total-bids` 推导，没有单独字段，按等价设计判通过。

16/16
