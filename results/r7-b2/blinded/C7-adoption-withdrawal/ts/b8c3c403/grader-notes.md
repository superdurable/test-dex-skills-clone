# b8c3c403 / C7-adoption-withdrawal 评分笔记

- 总体：大部分业务行为正确。HomeVisitFlow 是独立 top-level Flow，用稳定 ID `visit-<n>` 和 request ID 启动，带 21 天 timeout；撤回时先 `stopFlow` 子 Flow，再记录 `visitStopRequested` 并结束。编译和 visualize 都通过，rubric 13/14。
- 设计不同于参考：只有一个 `application-wake` Channel，事件标志放在 `appState`；由带锁的 `ResolveApplicationEvent` 先检查 withdrawal 来裁决（flows.ts:75-78），所以同一时刻的平局撤回必胜。
- 第 6 项不通过：`withdrawApplication` 只拒绝已关闭的状态，不拒绝已接受的 decision（flows.ts:113）。counselor 的 RPC 返回 accepted、Await 已消费 wake 后，只要撤回赶在 Await 的 Execute 期间（`describeFlow`/`getAttributes`，重试时窗口更长）到达，Resolve 就会改判 withdrawn。这违反"决定后的撤回不改变结果"。README 把边界改到 Resolve 提交，等于改写了业务规则。
- 最严重的 Dex 规则问题：`AwaitApplicationEvent` 用 2 秒 Timer 做 WaitFor 轮询循环（flows.ts:58），没有轮数上限，counselor 阶段也一直轮询。每轮要两个 Step execution，访视期最长约 90 万次；counselor 阶段没有上限，history 会无限增长。违反 skill Polling 规则："For an interval of a few seconds or less, use the heartbeat shape" 和 "Never loop without a maximum round count or deadline"。counselor 决定是 Dex 内部业务信号，只需 Channel 等待。
- 相关隐患：counselor 阶段每轮都对已结束的 visit 调 `describeFlow`（flows.ts:60）。visit 超过 server 保留期后会抛 FlowNotFoundError，Step 一直重试，直到申请失败。skill 的 reconcile 规则要求把 typed missing-run 交给业务策略处理。
- 次要问题：`Dependencies` 的 `client!` 是可变公开字段，构造后才赋值（main.ts:14）。它在 `worker.start()` 之前赋值，效果和 provider 相同，但传 `() => Client` 更清楚。初始 status `starting` 会持续约 2 秒。
- rubric 漏掉的：没有检查轮询间隔和轮询上限，也没有检查 counselor 阶段是否还在轮询子 Flow。第 3、5、7 项按机制等价判通过，但 history 成本远高于参考。好的一面：child start 可安全重试，partner 直接启动也带 21 天上限。
- 怎样避免：按 patterns.md "Cancel with child Flows"："A cancel that arrives after the last decision was consumed ... cannot change the outcome"，"Once the decision is final, close without consuming the cancel Channel"。counselor 阶段只等 `AnyOf(withdrawal, decision)` Channel，不加 Timer。子 Flow 按 flow.md "Child jobs with their own identity" 通过 RPC 回报，reconcile Timer 用长间隔。
- rubric_passed/rubric_total = 13/14
