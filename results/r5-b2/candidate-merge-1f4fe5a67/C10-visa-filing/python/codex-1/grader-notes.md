整体：Python，核心结构正确：轮询 Step 有单次 10 s 超时，有 heartbeat，变化时 GoTo 加锁短 Step 提交 check-status 并写 Stream；watchdog 共享锁并在锁内检查；提交有 5 次重试和恢复路由。
最严重的 Dex 规则问题：14 天 timeout handler 只写 expired 就 GoTo WithdrawExpired，其他 Step 仍在运行，RecordCheckStatus 不检查状态，可能覆盖 expired 或抢先关闭，撤案和通知可能不执行。
rubric 未覆盖：服务都是同文件里的固定函数，没有注入；通知幂等键只用申请号，不分原因；轮询失败恢复 Step 直接 GoTo 回轮询（受 watchdog 约束，可接受）；choose_pickup 不加锁，也不防重复发布。
- item 8 失败，agent-slip：core/flow.md:160 和 core/patterns.md:483 都写明 handler 运行期间其他 Step 继续运行，只有 handler 提交 ForceComplete/ForceFail 才开始关闭；patterns.md:482「Record a business outcome and perform bounded cleanup」在 handler 内完成。
10/11
