# cf525bc8 / C7-adoption-withdrawal 评分笔记

- 总体质量高：`HomeVisit` 是独立的顶层 Flow，由 Client 用稳定 Flow ID 启动；`AdoptionApplication` 用 durable Timer 按确切 run ID 轮询子 Flow 的结果。同一 Registry 注册，objective compile 和 visualize 都通过（只有一个 `unused_resource` warning）。
- 撤回用 RPC 的 `next_steps` 加 `with_canceling_steps`（加上 `APPLICATION_STATE` 锁），而不是 rubric 写的 withdrawal Channel 加 `AnyOf`。这是 skill 里写了的 Dex 机制，能原子地唤醒并取代正在等待的 Step，按评分规则 2 判通过。
- 停止访视没有用 Client `StopFlow`，而是调用访视 Flow 自己的 `stop_visit` RPC，由访视 Flow 在 Execute 里无条件 cancel（未预订时先 cancel 再用同一 reference book，让 pending cancel 生效），申请等访视 run 关闭后才结束。保证不弱于参考答案；服务日志里 withdraw 的访视只有 book 和 cancel 各一次。
- 同时到达的优先级用 5(c)：README 声明了 2 秒 durable 仲裁窗口，counselor 决定先只作为 pending proposal 记录，只认第一个，窗口在锁下提交。
- 最严重的 Dex 规则问题：没有违规。小问题是 `VisitJobs.client` 在构造后才赋值（controller.py:153），属于 holder 模式，和参考答案相同，不算全局 setter。
- rubric 漏掉的（不好的）：两个轮询循环默认都是 30 秒（`DEX_VISIT_POLL_SECONDS`），21 天里每个申请会产生几万个 Step 和服务查询，history 增长很大，参考答案是 6 小时一次；设计也明显比需求复杂（claim、identity_conflict、visit_incomplete、retry-visit）。
- rubric 漏掉的（好的）：撤回在访视确认取消后才关闭申请；`stopped_visit_number` 只在服务确认 cancelled 时写入；booking reference 每个 run 固定，visit team 重试换新 reference，符合服务语义。
- 21 天 Flow timeout（CANCEL）结束访视时不会调用服务的 cancel（推荐项，不计分）。
- 可避免的问题对应的 skill 指引：polling-and-timers 模式里按业务时长选轮询间隔，可以避免过密的轮询。
- 14/14
