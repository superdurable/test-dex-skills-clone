# 354c747c (ts) grader notes

- 并行结构正确：Join fork / endBranch / forAllBranches，branch 输入有界，10 分钟 method/heartbeat timeout + 1 小时 retry。
- 最严重问题（item 2）：重试耗尽走 ExecuteFailure.proceedTo(RecordRenderFailure)，它以 outcome "failed" 结束 branch；PackOrder 不检查 outcome，照样写 "ready" 并完成。这与「An order is ready only when every one of its photos is rendered」直接矛盾。
- item 2 原因分类：agent-slip。prompt 明确给出 ready 条件；dex-sdk/references/core/flow.md:190-193 要求为每个外部副作用决定「what happens after retry exhaustion」并建模 business-failure transition，agent 做了决定但违背了业务规则。同 case 两个 Rust run 用 force_fail 处理了同一情形。
- 其他（rubric 未覆盖）：validate 拒绝订单内重复 photo ID（prompt 未要求，可能误拒合法订单）；PackJob 把整份订单（最多 200 张）传给 join Step，只为取 orderId，可只传 orderId。
- 修正方式：PackOrder 若有 failed 结果则写失败状态并 forceFail，或干脆不设 failure route 让 Flow 失败。

rubric: 10/11
