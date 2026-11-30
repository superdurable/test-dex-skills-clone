# C3-auction-bids / 882f25f4 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；RPC 无锁、只发布到 Channel，单个 `RunAuction` Step 独占消费并写入 50 条一块的 `bidChunks` AttributeMap，保留窗口精确到 2,000 条，读取路径用一次 `get_attributes` 快照分页，controller 用 `RECEIPTS` 等待 receipt 并做对账（reconcile），还附带 2,140 条并发出价的保留集成测试。
- 最严重的 Dex 规则问题（item 6）：`src/flow.rs:165-173` 在 WaitFor 里用存储的 `last_bid_at` 减去 `SystemTime::now()` 算 Timer 时长；`src/flow.rs:181` 除了 `has_any_timer_fired()` 之外还用 `accepted_at >= state.deadline()` 做时钟比较来判定流拍。skill 写明 "A Timer fires at or shortly after its time. The business needs no drift correction or second clock check"，惯用做法是每次回环注册一个新的 `Timer(30d)`，只靠 Timer 是否触发来决定流拍。
- item 5 按替代机制给过：没有拆成两个 Channel，也没用 `ForceCompleteIfChannelsEmpty`，而是让出价和结束请求共用一个 FIFO Channel `auctionCommands`。排在结束之前的出价和结束说明在同一个 commit 里保存；排在结束之后的出价没有被记录，controller 告诉出价人 `Rejected::Ended`（`src/controller.rs:106-113`）。这里"接受"指被 Step 录入，不是 RPC 返回 Ok，所以没有丢失已接受的出价。这个判断依赖 controller 的语义，RPC 本身对排在结束之后的出价仍然返回 Ok。
- rubric 没覆盖到的优点：用请求 UUID 和 `RECEIPTS` 做幂等去重，按保留窗口一起删除 receipt，状态有界；controller 对可重试的 gRPC 错误做有限次重试。
- rubric 没覆盖到的风险：单 Channel 设计下，时钟检查那条分支（flow.rs:181）会把已经消费的出价批次整批丢弃，只能靠 controller 对账把结果改成 Ended，没有走 Timer 获胜的 AnyOf 语义；`seller` 的身份校验只比对字符串，README 里已说明这一点。
- 能避免失败的 skill 指导：`dex-app-builder/references/core/patterns.md` 的 Idle Timer / Idle Timer with Resolution（AnyOf(activity, Timer(window))，Execute 只问哪个 Condition 获胜）和 `SKILL.md` 里"不需要第二次时钟检查"那条规则。

rubric_passed/rubric_total = 15/16
