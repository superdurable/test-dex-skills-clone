# C12 评分笔记（run 59e29a44）

- 整体质量高：每个 gym 一个长期 `GymFlow`（start step 初始化 `check_in_head`，`awaitGymClosure` 等 `close_requests` 后 `GracefulComplete`），成员和签到都是 Flow 的 Attribute，controller 用 request ID 保证 start/close/check-in 可重试。
- 成员目录采用 rubric 认可的等价方案：每个成员一个 `members` 实例（key 为规范化卡号的 base64），controller 在 `RPCInvokeOptions` 中对该实例同时 lock + load，与 skill `go/patterns.md` "Partitioned AttributeMaps" 写法一致；另加 `ExpectedRevision` 乐观并发，过期修改明确返回 revision-conflict，不会静默覆盖。
- 签到日志：`check_in_head` + `current` + 以块号命名的不可变归档块，满 100 条在同一 RPC 内归档；分页 token 为 `runID:endSequence`，按绝对序号锚定，页面可跨两个块但稳定；查询和分页用 Client `GetAttributes` 只读指定实例，而非 RPC，保证相同。
- 最严重的 Dex 规则问题：无严重违规。小问题是 `RegisterMember`/`UpdateMember` 注册上未声明锁需求，锁完全依赖调用方传入（`dexcli visualize` 报 `lock_requirement_not_declared`，flow.go:20）；若有其他调用方漏传锁会出现并发丢更新。按 skill `verification-handoff.md`/`core/testing.md` 提到的 declared lock requirements（`dex.WritesRequireAttributeLock`）声明即可消除。
- `RecordCheckIn` 在 RPC 中读 `time.Now()` 记录时间戳，符合 SKILL.md "Reading the time to record a timestamp ... is fine"；时间来自服务端而非前台输入，可接受。
- rubric 未覆盖：签到未校验卡号是否已注册（rubric 列为可接受）；单个 run 的状态容量（rubric 明确不计分）；正面的点是 controller 对 lock conflict 做有界退避重试，并用 run ID 防止跨 enrollment 复用旧 token。
- 无失败项，无需追溯 skill 指导。

9/9
