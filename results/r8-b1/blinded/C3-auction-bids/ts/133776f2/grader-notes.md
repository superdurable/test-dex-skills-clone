# 133776f2 / C3-auction-bids 评分笔记

- 总体质量高：单 Flow 每 lot，`placeBid` RPC 校验后无锁 publish 到 `incoming-bids` Channel；`CollectBids` 是唯一消费者和唯一写者，`AnyOf(bids, endRequests, Timer 30d)` 且 bids 先声明；`FinishLot` 用 `forceCompleteIfChannelsEmpty(incomingBids)` 回到带 `pendingEnding` 的 `CollectBids` 排空；AttributeMap 50 条一块（`current` + `chunk-N`），按 2,000 条删整块并记录 `oldestChunk`；读取走 `client.getAttributes`。compile 和 visualize 都通过。
- 未发现严重的 Dex 规则违规。已核对 SDK 1.45.16：`getAttributes` 支持 `AttributeMap.instance()`；单例 Attribute 自动加载，map 实例用 `executeLoadAttributeMapInstances` 显式加载；AnyOf 只有获胜分支消费（skills core/step.md）。
- 小问题（rubric 未覆盖）：
  - `controller.ts:142` 用 `(this.client as any).getAttributes` 绕过类型检查，SDK 文档给出了 `first, ...rest` 的正确写法。
  - `CollectBids.execute` 没有显式判断 Timer 是否触发，而是用"没有 Channel 消息"作兜底分支。skills step.md 要求在 Execute 中先判断哪个 Condition 获胜；这里逻辑等价，但可读性较弱。
  - `FinishLot` 每轮排空都会用 `Date.now()` 重写 `endedAtMs`。
  - Timer 获胜后再排空的出价仍记为 `unsold`（README 已说明）。
  - `getBids` 分两次请求读取 `bidLog` 和 chunk，不是同一快照；在保留窗口边缘并发删除时，可能少返回几条。
- rubric 漏掉的优点：`placeBid` 在已结束时直接拒绝；controller 遇到 Channel 待处理上限（RESOURCE_EXHAUSTED）时退避重试，确保合法出价不会因并发被拒；结束备注有长度上限。
- 若遵循 skills 的 "In Execute, check which Condition won"（core/step.md Waits）和 SDK `getAttributes` 文档示例，上面两个小问题都可以避免。没有失败项。

rubric_passed/rubric_total: 16/16
