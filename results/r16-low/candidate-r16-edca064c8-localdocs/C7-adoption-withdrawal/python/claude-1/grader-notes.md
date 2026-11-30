# C7-adoption-withdrawal / 948286e2 评分笔记

- 整体质量高：HomeVisitFlow 是独立 Flow（Flow ID = visit number），通过 Client 启动并用 RPC -> `VISIT_REPORTS` Channel 回报结果，外加 10 分钟 reconcile Timer 兜底；21 天 Flow timeout + `handle_timeout` 取消服务端预约；partner 直接启动用同一 `visit_start_options()`。
- 撤回优先级用 `STATUS` 锁实现：withdraw RPC 在锁内 transactional 地写 withdrawn 并 publish；visit 结果和顾问决定只在持锁 Execute 中定稿且先检查 withdrawn；决定 RPC 只回"已排队"。README 写明了这个定义，满足 item 5。
- item 4 用了不同机制：不是 `StopFlow`，而是调用 visit Flow 的 `stop_visit` RPC（取消 BookVisit/PollVisit，转入 CancelVisit 无条件调用 cancel）。visit Flow 自己负责取消，durable 且覆盖"尚未预约"的情况，按同等保证判过。
- 服务日志：无重复 apply、无多 reference；预约 reference `book:<flow_id>:<run_id>` 跨重试稳定。
- 最严重的 Dex 规则问题（rubric 未覆盖）：轮询和 reconcile 频率过高。visit Flow 退避到 10 分钟上限，application Flow 每 10 分钟 reconcile 一次（AwaitVisit -> ApplyVisitResult 两个 Step），一个 21 天的 visit 会在两个 Flow 中各累积约 3000 轮 Step 执行，history 明显膨胀。skill `core/patterns/polling-and-timers.md` 指出 Timer 形状每轮都记入 history，应按业务时长选更长间隔（参考答案 6 小时）。
- 次要问题：`PollVisit.wait_for` 里的 `_poll_delay` 用 `datetime.now(UTC)` 计算 Timer 时长，WaitFor 结果依赖墙钟，有确定性隐患；`Services.client` 和 `report_visit` 在构造后才填入（与参考答案的 holder 做法相同，可接受，但偏离构造注入精神）；`dexcli visualize` 给出 `lock_requirement_not_declared` 警告，实际三处写入共用 `STATUS.lock()`，可声明 `writes_require_lock` 消除。
- 边界情况：timeout 正在 CancelVisit 时到达 `stop_visit` RPC，可能并发出现两个 CancelVisit/ReportOutcome；`StopVisit` 停的是该 visit number 的最新 run（包括 visit team 的重试 run），而不是已认领的 run_id。
- rubric 遗漏：未检查轮询频率/history 成本，也未检查跨 Flow 回报（visit Flow Execute 调用 application RPC）的耦合和失败吞掉的处理（这里由 reconcile Timer 兜底，做得对）。

14/14
