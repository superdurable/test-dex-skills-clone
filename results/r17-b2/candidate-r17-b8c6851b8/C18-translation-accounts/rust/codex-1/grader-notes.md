# C18-translation-accounts / 65641c3d 评分说明

- 整体：设计跟参考答案反过来。每个文档一个顶层 `TranslationFlow`（`T-<uuid>`），它自己把文档提交给 `AccountFlow`。`AccountFlow` 是一个永不结束的 lease 管理器：`Intake` Attribute 里放 waiting 队列和 running 列表，都在 INTAKE 锁下修改。25/500 上限、按客户哈希路由、用文档做 vendor 幂等 key、6 小时的 method timeout 加心跳都做对了。编译和 visualize 都通过；services 日志没有重复 apply 的 business key。
- 最严重的 Dex 规则问题：`MonitorTranslation` 对每个 lease 每 2 秒用 Client 做一次 `describe_flow`，轮询另一个 Flow 的状态（src/account.rs:210-242）。一次翻译最长 6 小时以上，25 个 lease 意味着 account Flow 里有大量 Step 执行和跨 Flow 调用。这违反了 SKILL.md「Flow boundaries」（不要在每次 poll 时跨 Flow 调用）。也没有采用「Top-level child Flows」里的做法：子 Flow 用 RPC 回报结果作为快路径，父 Flow 按 Run ID 读状态。
- 第 4 项不通过：close 后 account run 不结束，只是把 mode 改成 Closed（src/account.rs:138-150,156-158），没有做到「then it shuts down」。照 parallel.md「Long-lived parent」的做法，worker 在 graceful completion 或 Wake 消息后 DeadEnd，Flow 在最后一个分支结束时完成，就能避免这个问题。
- 被拒的 offer 每 5 秒固定重试一次，没有退避（src/translation.rs:187-192,283-289）。持久性没问题，但队列满的时候，每个等待的文档每 5 秒都会对 account 发一次 RPC，同样是跨 Flow 轮询。
- close 的截止判断用 RPC handler 里 Worker 的 `SystemTime::now()` 去比 Server 的 run 开始时间（src/account.rs:83,141; translation.rs:217-220）。这要求两边时钟同步（README 承认了），时钟偏差会把文档判到错误的一边。
- 已经 Queued 的 translation run 是 dead_end 状态，只能等 `GrantLease`，自己从不再检查。如果 account run 因为运维操作异常结束，默认的 `IdReusePolicy` 是 Disallow，加上 `ignore_already_started`，这些文档会永远卡住；rubric 没有覆盖这种情况。
- 好的地方（rubric 没有计分）：stop/retry 按翻译号操作；stop 前先从队列撤回；结果不明时 lease 保留 6 小时窗口（SettleCall）；同一个 offer 用同一个 RPC request ID 去重；lease 绑定 run ID，防止操作员 retry 后被重复授权。
- rubric 的遗漏：第 2 项只看上限，不看等待机制的代价，所以 2 秒一次的跨 Flow 轮询不扣分；第 7 项接受在同一个 run 里逻辑重开，这样第 4 项就成了唯一扣分的地方。
- 9/10
