# 5d8d9dd2 / C18-translation-accounts 评分笔记

- 整体：编译和 `dexcli visualize` 都通过。设计与参考答案差别很大：每个文档对应一个顶层 `TranslationFlow`（同时承担提交和翻译），`VendorAccountFlow` 是一个永不结束的准入 Flow，用一个加锁的 `account-state` Attribute 保存等待队列（`VecDeque`）和运行中的预留。vendor 调用、超时、heartbeat 和 reference 都写得很扎实；服务日志显示 67 次 applied、2 次 duplicate，没有同一业务 key 对应多个 reference 的情况。
- 最严重的 Dex 规则问题：并发上限靠轮询实现。每个等待中的文档每 2-5 s 用 Timer 循环调一次 `CHECK_RESERVATION`/`CLAIM_RESERVATION`（`src/translation.rs:228-263`），循环没有上限。一个账户最多有 500 个等待文档，相当于每秒上百次 RPC，history 也会不断增长。rubric 第 2 项明确判这种“计数器 + Timer 重试”失败，`rpc.md` 也写了“等待状态变化不用轮询 RPC”。
- 第 4 项失败：关闭 intake 时，关闭和 offer 在同一把锁下，运行中的翻译会跑完，排队文档也保留下来，这几点都对。但账户 Flow 从不结束（`StepList::empty()`），所以“然后关闭”只是一个状态值，被搁置的文档 Flow 会一直轮询下去。
- 被判通过、但需要注意的做法：`OfferDocument` 在被拒绝时按固定 2-5 s 间隔重新 offer，没有退避，这一点和参考答案不同（参考答案靠 Step retry 指数退避）。`close` 在 RPC 里用 Worker 的 `SystemTime::now()`，再和 server 的 `flow_started_at` 比较，存在时钟偏差（README 已说明）。`InspectReservations` 每 60 s 对最多 525 个 job 调 `describe_flow` 做对账。被异常终止的 run 会多占槽位 6 h。
- rubric 没覆盖的优点：offer 按 JobRun 去重；Stop RPC 和 `AuthorizeTranslation` 共用 `STOP_REQUESTED` 锁；vendor 结果不确定时，先保留槽位 6 h 再释放；`retry` 沿用同一个 vendor reference。reqwest 客户端设置了 6h+30s 的超时（Rust 阻塞调用推荐这样做，本方案满足）。
- rubric 没覆盖的缺点：整个设计里没有 Channel，等待队列放在单个 Attribute 中，每次 RPC 都整体重写；准入状态完全靠跨 Flow 的高频 RPC 维持（`flow.md` 第 4 问提醒要注意这类开销）。
- 如何避免：按 `patterns/parallel.md` 的 Long-lived parent 来做，即用 Channel 存等待文档、开固定 25 个 worker Step、`AnyOf(document, notice)`、全部 worker 结束后 run 完成，并按 Back pressure 用 Step retry 退避重新 offer，第 2 和第 4 项就能通过；`timer.md` 也要求轮询 Timer 循环要有上限。

8/10
