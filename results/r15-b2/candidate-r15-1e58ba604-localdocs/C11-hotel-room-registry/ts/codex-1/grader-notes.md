# e11baff9 / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 Flow，Flow ID 是 `room-` 加 `[hotelCode, roomNumber]` JSON 的 sha256，编码无歧义；`RegisterWithPms` 不持锁，在 Execute 里调用 PMS，带稳定 reference；room 记录和 `revision=1` 在同一次 commit 写入，controller 用 `waitForAttributeMatch(revision > 0)` 提前返回。
- key-card Step 的 heartbeat 和 method timeout 都是 8.5 分钟，传了 `cancellationSignal`，undici 也设了客户端超时；结果由加锁的短 Step `SaveKeyCardSetup` 合并，并递增 revision。RPC 用 `roomState` 锁加 expectedRevision；锁冲突和 stale 都返回 409，提示用户重试。
- 最严重的 Dex 规则问题（第 5 项失败）：`SetupKeyCards` 和 `RegisterWithPms` 用完 3 次尝试后，经 `ExecuteFailure.proceedTo(Retry*)` 等 60 秒 Timer，再 goTo 回原 Step。这个循环没有上限，等于"永不放弃"的重试：provider 永久失败时 Flow 会一直重试，也不记录失败。
- 单个 `state` JSON Attribute 投影到 jsonb 列，再由 generated columns 拆成各字段。它满足分析师的 SQL 需求，所以第 2 项判通过。不过这偏离了"每个业务字段一个 Attribute"的常见做法。
- 重复注册时，controller 在 `FlowAlreadyStartedError` 分支读 Dex 内的 `original_registration` fingerprint 来区分同详情和不同详情。这是合法的 Dex 读取，也能兜住 request ID 去重窗口过期的情况。
- rubric 未覆盖的优点：输入校验严格，README 写了 SQL 权限和同步丢失的处理；本地用真实 dexcli dev 加 PostgreSQL 验证过，服务日志显示每个房间各 1 次 PMS 和 1 次 key-card 调用，没有重复 apply。
- rubric 未覆盖的缺点：重试循环没有失败记录 Attribute，前台看不到 key-card 失败；注册 Step 也有同样的无限循环。
- 客观检查：compile pass。visualize 在 job.json 中是 error，复跑后的诊断是 `typescript_analyzer_failed`：工作区没有 node_modules，属于环境问题，不是 Flow 本身的诊断，所以记为 skipped。
- 能避免失败的 skill 指引：SKILL.md 的 "Workers, attempts, and time bounds"（重试预算要有界），以及 error-handling.md 里 exhausted retries 的失败路由：用尽后记录错误 Attribute 并保持房间打开，不要无条件回到原 Step。

9/10
