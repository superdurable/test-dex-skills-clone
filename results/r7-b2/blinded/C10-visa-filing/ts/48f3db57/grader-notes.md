# C10-visa-filing / 48f3db57 评分说明

- 总体质量高：TypeScript 解答用 WaitFor Timer 形态轮询（每轮 Execute 一次带 15 s 超时的查询），短 Step `RecordCheckStatus` 在 `stage` lock 下同时提交 `check-status` Attribute 和 Stream 消息，只在变化时写；3 天 watchdog（`WatchCheckDeadline`）从提交时启动并与提交结果的 Step 共用 lock；14 天用 Flow timeout + `handleTimeout`；提交失败用 `ExecuteFailure` 路由到可重复的记录 Step。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题：无实质违规。较小的点：
  - 轮询循环带 round 但没有最大轮次，终止依赖 3 天 watchdog 取消 `PollCheckStatus` 并结束 Flow；skills `patterns.md` 接受「maximum round count or deadline」，因此判通过。
  - `handleTimeout` 在没有 case number 时也按我方 reference 调用 withdraw，依赖 fake portal 文档里「无 case 时 no-op」的约定；等价于参考答案的「无 case number 时跳过」，而且能覆盖提交请求已到 portal 但尚未提交到 Dex 的情况。
  - `RecordExpiryCleanupFailed` 只能经由 timeout handler 的 failure 路由到达，analyzer 报 `unreachable_step` warning（README 已说明）。
  - `refused` 和 `expired` 用 `forceComplete`（参考答案对 expired 用 forceFail），两种都是有效的业务收尾。
- rubric 没覆盖的优点：timeout handler 失败有兜底 Step（通知 staff）；通知都有稳定 key；controller 在 Stream 静默时回读 Attribute 补齐（Stream 只是 best effort），并用 sequence 去重；pickup RPC 校验阶段并拒绝重复选择。
- rubric 没覆盖的小问题：`Stream.write` 在 Execute 中是立即发送的，如果 `RecordCheckStatus` 提交失败后重试，可能出现重复消息（rubric 接受），controller 的 sequence 去重已处理。`readStream` 初始 token 为空时从保留的头部开始重放，同样靠 sequence 去重。
- 没有失败项，所以不需要指出哪条 skill 指引本可避免失败。

11/11
