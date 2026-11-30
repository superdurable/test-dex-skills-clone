# 346581fb / C19-exam-sheet-marking 评分笔记

- 总体：质量高。会话 Flow 用 10 个固定 worker Step 和两个各 1,000 条的 waiting Channel，用一把 Attribute 锁（`WAITING.lock()`）把准入 RPC、取单、记结果和结束判断串起来。grading 是顶层 `GradeSheetFlow`，Flow ID 就是 grading number，在 Execute 里调 scoring 服务，后台 heartbeat 覆盖长调用。services 日志 205 次调用，没有重复 key，也没有一个 key 带多个 reference。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是在同一把锁下检查 `WAITING==0 && GRADING==0` 后 `force_complete`。按 skill（Step 持锁到 decision commit；ForceComplete 之后新的 locking RPC 返回 FLOW_CLOSING），保证与原子 drain 等价，所以判通过。但这比 skill 推荐的 drain 写法更依赖锁语义，可读性差一些。
- 最严重的 Dex 规则问题：没有违反评分项的问题。次要问题：`marking/app.py` 的 `Deps` 构造后再赋值 client 和 Flow（late-bound 的可变字段，等于构造后注入），不符合构造器注入规则。
- 设计偏重：没用 SubFlow，而是 Client 启动顶层 Flow，加上 RPC 回报，再每 5 分钟 Timer 对账（`AwaitGrading`）。这个设计持久、正确，但一小时的 grading 会循环十几次 Step execution，比 SubFlow 复杂得多。
- rubric 没覆盖的优点：`submit_sheet` 用 `ADMITTED` AttributeMap 按 sheet id 去重；首批超过 2,000 时返回 overflow，让 station 重发；4xx 永久错误不消耗重试，直接记 failed。
- rubric 没覆盖的风险：`StartGrading`/`AwaitGrading` 里的 Client 调用用默认重试，重试耗尽后整个会话 Flow 失败，没有 failure route；visualize 报 `lock_requirement_not_declared`，计数 Attribute 没声明 writes_require_lock。
- 同步阻塞的 urllib 放在 `asyncio.to_thread` 里，取消不能中断线程，但已设置 65 分钟客户端超时，符合建议。
- 遵循 skill 的 Short-lived parent 模式（SubFlow，加锁计数器，加 `ForceCompleteIfChannelsEmpty`）能得到更简单的等价设计，不需要对账 Timer 和回报 RPC。

10/10
