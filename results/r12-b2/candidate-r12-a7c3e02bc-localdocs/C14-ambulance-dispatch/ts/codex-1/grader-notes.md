# e4a57781 / C14-ambulance-dispatch 评分说明

- 总体质量高：TypeScript 编译和 `dexcli visualize` 均通过，0 诊断；cancelling partial join（`forBranches(round, 2)` + `withCancelingSiblingSteps(RequestStationCrew)`）写法标准，round 不 reset，dispatch reference 稳定，provider 和 station 调用都传 `context.cancellationSignal`，本地 verify 运行记录显示 completed、两队 dispatch、三站 withdraw。
- 最需要注意的偏离（未扣分）：地址查找没有用 skill 推荐的 "winner 返回 `withCancelingSiblingSteps`"，而是 LocateAddress 发布到 `lookupResults` Channel，再由 ChooseLocation 收集并按 Step type 取消。效果等价（durable、无重复、也处理了"三家都失败"），但取消要多等一次 Step 调度，按分钟计费的 loser 会多开一小段时间；第 1、3 项按等价设计判通过。
- 超时偏短（未扣分）：LocateAddress 和 RequestStationCrew 的 execute/heartbeat timeout 是 180s，参考答案用 5 和 10 分钟。prompt 说"几秒到几分钟"，超过 3 分钟的 provider 会被反复超时，最后被放弃。
- rubric 没覆盖的风险：WithdrawStationRequests 和 DispatchCrew 都没有设 `executeFailure`；DispatchCrew 只重试 6 次、总共 60s，dispatch 服务短暂不可用就会让整个 run 失败，可能还有 dispatch 没完成。Withdraw 用的是自己编的 withdraw 服务，和 skill 里"已生效的 reservation 用单独、有界、幂等的调用撤回"一致，算加分。
- rubric 没覆盖的加分点：startFlow 带 `requestId`、`IdReusePolicy.DISALLOW`，同一 incident 换地址重复提交会报冲突；fake 服务用 marker 文件模拟幂等和 dispatch 后超时。
- 对应 skill 指引：`patterns.md#first-win-parallel-steps`（winner 在自己的 decision 里 sibling cancel）能避免多一跳的取消延迟；"调用会跑几分钟时，heartbeat timeout 要比调用长"这条能避免 180s 超时偏短。
- 10/10
