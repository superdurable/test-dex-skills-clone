# 43e4e60a C7-adoption-withdrawal 评分笔记

- 总体质量高。HomeVisitFlow 是独立的顶层 Flow，Flow ID 是 `HV-<application number>`，申请 Flow 用 Client start_flow 加 request_id 启动它，再用 durable Timer 轮询 describe_flow 读取结果。booking reference 是 `<visit number>/<run id>`，Execute 重试时不变。访视 Flow 有 21 天 Flow timeout 和 HANDLER，超时时会取消服务端预约。服务日志里每个 reference 只预约了一次，撤回后 cancel 先 applied、再 no_op；伙伴直接启动的访视在预约到达前被取消时，结果是 pending_until_start。
- 机制和参考答案不同：没有用 Channel。撤回 RPC 和决定 RPC 都持 STATUS 锁，在同一次 commit 里记录结果，用 with_canceling_steps 取消等待中的 Step，并启动下一个 Step。等顾问时用 dead_end 保持 Flow 运行（skills step.md 确认没有活动 Step 的 Flow 仍可由 RPC 推进）。这是 rubric 5(a) 的提交顺序窗口，README 也写明了这个定义，所以第 3、7 项按等价机制通过。
- 第 4 项：停止访视时调访视 Flow 自己的 cancel_visit RPC，没有用 StopFlow，并且无条件直接调服务端 cancellation，覆盖了预约还在路上的情况。
- 最严重的 Dex 规则问题：没有违反硬规则。主要的设计缺点在效率：两个 Flow 都以最长 5 分钟的间隔轮询，一次 21 天的访视每个 Flow 约产生 6000 次 Step 执行，历史膨胀明显（参考答案是 6 小时）。申请 Flow 也是轮询子 Flow 状态，没有用 SubFlow Condition 或回调 RPC。
- rubric 没覆盖的地方：好的方面有 visit number 冲突检测（只认领 application-number 相同的访视，StartVisit）、controller 对 RpcLockConflictError 退避重试、伙伴启动和访视团队按号停止都有入口；不足是 dexcli 报了 3 个 lock_requirement_not_declared 警告（Attribute 没有声明 writes_require_lock），README 也承认访视团队直接用 StopFlow 停访视不会取消服务端预约。
- 本轮没有失败项。按 skills polling-and-timers 的建议，把轮询间隔调到和业务时长相称，或改成 SubFlow，即可避免历史膨胀。

rubric_passed/rubric_total: 14/14
