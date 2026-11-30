实现用同一把 AUCTION 锁确定出价、卖家关闭和超时关闭的先后顺序。每笔已接纳的出价在同一次提交中取得序号并持久化，旧 Timer 也会复核续期后的截止时间。
唯一扣分项是第 11 项。重复 start 不会创建第二场拍卖，但 CLI 会以错误退出。按 dex-app-builder/references/rust/primitives.md:459，可为同一 lot 的启动使用稳定的 request_id 并设置 ignore_already_started(true)，让重试返回已有 Run ID。
评分表之外，src/live_tests.rs:93 覆盖了 128 个并发调用，src/live_tests.rs:148 核对了 2,105 次出价后完整保留的 2,000 个序号。src/auction.rs:124 和 src/auction.rs:222 另设了题目未指定的 512 字节 bidder 和 4,096 字节备注上限。
15/16
