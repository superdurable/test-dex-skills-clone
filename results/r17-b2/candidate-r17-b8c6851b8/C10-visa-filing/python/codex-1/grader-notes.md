# b47d9bdb / C10-visa-filing 评分笔记

- 总体质量高：采用 WaitFor Timer 轮询形态，提交、3 天 watchdog、14 天 Flow timeout handler、Attribute match 实时状态都正确实现，且全部调用提供的 portal 和 notification 服务（services.py），没有自写替身；compile 与 `dexcli visualize` 均通过（仅 `application-revision` 的 unused_resource warning）。
- 没有严重的 Dex 规则违例。较值得注意的点：`CheckDeadline` 的 3 天 Timer 时长由 `SubmitApplication` Execute 里的 Worker 时钟 `accepted_at` 推出并放在 Step input 中（flow.py:123,153,219），WaitFor 里再读 `datetime.now`；它立刻变成独立 watchdog Step 里的持久 Timer，保证仍成立，但依赖两次 Worker 时钟读数，skill 中 "A Timer's deadline is the Server timestamp of the WaitFor result plus its duration" 更推荐直接用 `Timer(3 days)` 于提交后启动。
- 状态查询是同步 Python 调用，无法观察取消，但 `urlopen(timeout=10)` 设了客户端超时（services.py:21），满足建议。
- rubric 未覆盖的优点：StartFlow 带由完整请求派生的 Request ID + `ignore_already_started`，重复 start 返回同一 Run ID；timeout handler 声明 STATE 锁；提交在 expired 时用 heartbeat "submission in flight" 判断是否需要用同一 reference 重放以找回 case number；RPC 对重复同一 slot 幂等返回成功。
- rubric 未覆盖的不足：
  - `check overdue` 之后轮询继续，后续 approved 会把 status 覆盖为 `awaiting pickup slot`（只保留 `check_overdue` 标志），README 已说明，属业务取舍。
  - controller 的 `choose_slot` 没有处理 `RpcLockConflictError` 的重试（只走 CLI 错误输出）；当前锁只被短 Step 和 handler 持有，影响很小。
  - notification 服务无去重 key，恢复 Step 或 handler 重试可能重复通知（与 reference 相同，服务限制）。
  - `past_legal_deadline` 用 Worker 时钟与 `flow_started_at` 比较，作为 Flow timeout 之外的附加守卫，无害但冗余。
- 遵循 skill 中 polling-and-timers.md 的 deadline watchdog 写法（Server 时间锚定的相对 Timer）与 error-handling.md 中 "RpcLockConflictError: retry the call with bounded backoff" 即可消除上述两个小问题。
- services log：submit 9 次 applied、9 次 refused，`applied_more_than_once` 与 `several_references` 为空。

11/11
