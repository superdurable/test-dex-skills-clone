# C14 aaee2084 评分笔记

- 整体质量高：compile 与 visualize 均通过；三段流程（三家 geocoding 首胜、五站部分 join、两车派遣）都用了正确的 Dex 原语，取消信号都传给了外部调用。
- 首胜部分没有用 winner 自己 `withCancelingSiblingSteps`，而是 `located` Join + `ChooseLocation` 的 `forFirstBranch` 再 `withCancelingSteps(LocateAddress, RecordLookupFailure)`；同样在一次提交里取消并写 location，无竞态，只多一次 Step 调度延迟，按等价设计判通过。
- 额外亮点：`Wait.anyOf(forFirstBranch, lookupFailures.forN(3))` 处理了三家都失败的情况（rubric 不评分）；派遣拆成每个 crew 一个 `DispatchCrew` 并用 `dispatched` Join 汇总，参考号由 `flowId` 加 `stationId` 构成，重试稳定。
- 最严重的 Dex 规则问题：无。
- rubric 漏掉的问题：`RequestCrew`（dispatch.ts:72）用了有界重试（3 次）但没有 `ExecuteFailure` 路由，一个站的系统反复失败就会让整个 run 失败，其余四站已经能凑够两车也没用；skill 中 "ExecuteFailure 结束单个分支" 的写法同样适用于这里。
- 小问题：`ConfirmDispatch` 用确认结果覆盖 `crews`，`selectedCrews` 和 `dispatchedCrews` 语义有些重叠；`location` 把 provider 和坐标合在一个 Attribute 里，可读但不如分开清楚。
- Flow ID 只由事件号得出，address 进 `requestId`，同一事件号换地址会报冲突，这种处理合理。
- rubric_passed/rubric_total: 10/10
