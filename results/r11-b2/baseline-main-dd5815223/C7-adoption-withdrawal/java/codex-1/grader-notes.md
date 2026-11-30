# 54d19290 / C7-adoption-withdrawal 评分笔记

- 总体：Java 方案完整，compile 和 visualize 都通过。HomeVisit 是独立 Flow，由 Step 通过 Client 用稳定 Flow ID `adoption-visit-<number>` 启动；三个入口都带 21 天 Flow timeout；结果通过 RPC 唤醒 Channel 加只读 RPC 读取；撤回走 Channel，状态和被停的 visit 号保存在 `application-state` Attribute。锁的使用和幂等处理（requestId、ignoreAlreadyStarted、run-specific stop）都很细。
- 最严重的 Dex 规则问题：用 1 秒 Timer 宽限窗口（`ARBITRATION_WINDOW`）定义"同时"。顾问的决定 RPC 已返回 true 之后，`CommitCounselorDecision` 仍然等 `withdrawals`，1 秒内到达的撤回会把结果改成 WITHDRAWN，违反"决定之后的撤回不改变任何东西"（item 6 失败）。skills `dex-app-builder/SKILL.md` 的 Ranked events 规则明确写了"never wait for new events with a clock or Timer grace window"，按 (a) 让决定 RPC 在同一把锁下把状态推进到已决定、关闭窗口，就能避免。
- 停 visit 用的是 visit 自己的带锁 `stopVisit` RPC（取消 Steps 后 graceful complete），没有用 Client `StopFlow`。业务保证等价，item 4 判通过；但这条路径要求 visit 的 Worker 可用，`StopFlow` 不需要。
- rubric 没覆盖的问题：`AwaitHomeVisit` 每分钟一个 Timer 轮询，最长持续 21 天（约 3 万次 Step 执行，history 很大），虽然已经有 `visitChanges` 唤醒；`decide` 返回 true 只代表"进入候选"，不代表决定生效，给调用方的语义有误导；业务输入里混入了测试用的 `fixture` 字段。
- rubric 没覆盖的优点：visit 被员工停掉、超时、无结果关闭时分别给出拒绝原因；对 visit 重试新 run 只跟随原 run；partner 和 retry 入口都复用同一个 21 天的启动方法。
- 如果遵守 skills 的 "Arbitrate by business priority"（选定 (a) 或 (b) 之一，不用时钟宽限窗口）和 patterns.md "Once the decision is final, close without consuming the cancel Channel"，item 6 就不会失败。

rubric_passed/rubric_total: 13/14
