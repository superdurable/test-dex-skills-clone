# 163ab5c9 / C13-archive-digitization 评分笔记

- 总体：结构清楚。StartDigitization 用 go_to_many 同时开两条 lane（一个 Step 类型带 kind 输入）；BeginBox 在 WaitFor 用持久 Timer 做 1 分钟间隔，Execute 与 RequestStop 共享 stop-requested 锁做准入检查（比参考答案更强的停止边界）；两条 lane 都 graceful_complete；进度按 kind 写进 AttributeMap，controller 能启动、停止、读两条 lane。compile 与 visualize 都通过。
- 最严重的 Dex 规则问题：服务调用没有幂等引用（item 7）。recognize_text()/correct_color() 不带 Flow ID、kind 和 box 号组成的引用，README 也承认重试会重新计算结果；换成真实服务后，一个调用成功但 Dex 未提交的 box 会被重复处理。
- 第二个问题（item 11）：把 5-20 分钟的 box 处理建模成 FinishBox::wait_for 里的固定 Timer（OCR 5 分钟、调色 7 分钟），Execute 里的假服务瞬间返回，FinishBox 没设 heartbeat timeout 或 method timeout。真实调用放进 Execute 后会被默认心跳超时打断并反复重试。Rust 的阻塞调用也没有客户端超时（建议项，不计分）。
- rubric 没覆盖的好处：stop channel 按 kind 一个 key，冷却期间收到停止会立即唤醒；controller 的 start 用 IdReusePolicy::Disallow + ignore_already_started + 由请求导出的 request_id；stop 对 RpcLockConflict 做有界退避重试。
- rubric 没覆盖的问题：Progress 用 boxes_done = work.number 覆盖写，依赖从 1 编号的约定；request_id 只含 box 数不含 collection ID（Flow ID 已区分，影响不大）。用一个 Timer 模拟外部服务耗时会让 Dex Web 上看到的是 Timer 等待，不是真实调用。
- 可避免失败的 skill 指引：dex-app-builder/SKILL.md 的 Must「No provider writes or polling in WaitFor ... Every provider write runs in Execute ... keyed by an ID that is stable across attempts」可避免 item 7；SKILL.md「Silent calls need a higher heartbeat timeout」和 references/verification-handoff.md「A stand-in for an external service keeps the real call's heartbeat timeout and is never modeled as a Timer」可避免 item 11。

rubric_passed/rubric_total = 9/11
