# C19 评分说明（run 4f246e5a）

- 总体：设计正确且相当严谨。等待队列、占用槽位和进度都放在同一把 `sheet-queue` Attribute 锁下；准入 RPC、派发 Step、结算 Step 共用这把锁，结束判断与准入是原子的，不会丢 sheet。grading 用 top-level `GradingJob`，用稳定 Flow ID 和 Request ID 启动，遇到 already-started 会做身份核对，符合技能 flow.md 中“Child jobs with their own identity”的写法。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：等待队列（最多 2,000 条）存在一个 JSON Attribute（`queue.waiting`）里，没有用 Channel。技能 patterns.md 和 SKILL.md 都要求按条目排队的意图用 Channel 并由 Step 消费。每次准入、派发、结算都整体重写这个约 200KB 的值，历史会明显膨胀。这个做法在正确性上等价，所以不扣 rubric 分。
- 次要问题：`CheckGrading` 用 1s Timer 加 15s `waitForFlow` 长轮询循环等待子 Flow。每张最长一小时的 sheet 会产生约 200 次 Step 执行，一个会话可能累计几十万次。技能推荐子 Flow 通过父 RPC 报告结果、Timer 只做兜底 reconcile，这样负载更低。
- rubric 没覆盖的优点：首批 sheet 作为 InitialAttribute 随 start 原子写入；用 `admissions` AttributeMap 和 firstBatch 做重复投递去重；子 Flow 设了超时（3h，大于重试预算）；子 Flow 失败或缺失时也会释放槽位，并记入 `failed` 计数；还做了 regrade 流程（不计分）。
- rubric 没覆盖的缺点：队列和轮询两处的可扩展性成本，见上两条。另外 `grading` 计数包含已预留但子 Flow 尚未启动的槽位（README 已说明）。
- 能避免上述问题的技能指引：SKILL.md 中“Queued command ... Channel, published through an RPC”；patterns.md:705“Use a Channel for per-item commands”；flow.md 中“The child reports through a parent RPC that publishes to a Channel”。
- rubric_passed/rubric_total: 9/9
