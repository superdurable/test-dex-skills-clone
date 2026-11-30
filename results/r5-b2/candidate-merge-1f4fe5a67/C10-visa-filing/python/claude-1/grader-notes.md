整体：Python，不用 Stream，改为让轮询 Step 通过 Client 调用本 Flow 的 RPC record_check_status，立刻提交状态、历史和 revision，controller 用 Attribute-match 实时推送；提交、恢复和 14 天 handler 都正确，演示用 skip_timer，没有缩短业务时长。
最严重的 Dex 规则问题：3 天 watchdog 不检查状态就判 overdue 并通知员工，锁也不和状态记录方共享，可能与已提交的 approved/refused 同时成立。
其次：生产默认轮询间隔 2 分钟等于 heartbeat timeout 2 分钟，每轮都会超时。
rubric 未覆盖：record_check_status 是公开 RPC，任何 Client 都能把检查设为 approved；LateBoundCheckStatusRecorder.bind 是构造后注入（违反构造注入）；RecordExpiryFailure 不可达（visualize 警告）。
- item 3 失败，agent-slip：core/patterns.md:318「Keep interval + call timeout <= heartbeat timeout - 10 s」。
- item 4 失败，agent-slip：core/patterns.md:321 要求 watchdog 与记录结果者声明同一锁，并在锁内读状态、仅在未完成时判 overdue。
9/11
