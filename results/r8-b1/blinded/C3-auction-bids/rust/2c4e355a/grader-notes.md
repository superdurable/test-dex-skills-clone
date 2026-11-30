# C3-auction-bids / 2c4e355a 评分笔记

- 总体：Rust 实现完整，编译与 `dexcli visualize` 通过；单个 `RecordActivity` 等待 Step 按 Channel 顺序追加，50 条一块的 `BID_CHUNKS` + 小 `CURRENT_BIDS`，旧块整块删除，读取 RPC 只加载需要的 1-2 个 map instance，controller 覆盖 start/bid/close/status/page。
- 最严重的 Dex 规则违反：`PlaceBid` 持有 `ADMISSION` 锁并读改写（`src/flow.rs:165,181-192`），而等待 Step 的 WaitFor 也读这个 Attribute。并发出价会被 lock conflict 拒绝，只靠 controller 无上限重试掩盖（`src/controller.rs:140`），违反"有效出价不能因别人同时出价被拒"。
- 第二个失败：30 天不活动靠 `deadline_ms`（最后出价的墙钟时间 + 30 天）与 `SystemTime::now()` 比较，Timer 只是剩余时间（`src/flow.rs:183,190,289-296`），还要 `ExpireAuction` 用 `armed_after_bid` 判断 Timer 是否过期；正确做法是每次 loop 回自身注册新的 30 天 Timer。
- 第 5 项按替代机制判过：单 FIFO Channel + 在同一把锁下封口并发布 End 标记，保证结束前接受的出价都排在 End 之前被记录；但这一保证恰恰依赖第 2 项违规的锁。
- rubric 未覆盖（坏）：controller 对 `RpcLockConflict` 无时间上限地重试（`controller.rs:140`）；RPC 用墙钟拒绝出价（`AuctionEnded`），与 Flow 内 Timer 是两套时间判断；状态在 Flow 实际完成前就显示 ended。
- rubric 未覆盖（好）：有并发 2064 条出价的集成测试、请求 ID 去重、关闭需要卖家身份、过期游标返回明确的 `CursorExpired`。
- 可避免失败的 skill 指导：`dex-app-builder/references/core/patterns.md` 的 Idle Timer with Resolution（第 515 行"RPC 只校验并发布，不写等待 Step 读或锁的 Attribute"；第 526 行"Why not write ... from the RPC"说明锁冲突）可避免第 2 项；同节第 516 行"新执行注册新 wait，所以每条消息后 inactivity Timer 重启"及 Idle Timer 一节可避免第 6 项。
- 14/16
