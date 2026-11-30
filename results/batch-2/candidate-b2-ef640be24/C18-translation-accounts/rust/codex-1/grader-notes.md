# bb9c2939 (Rust) grader notes

- 未完成交付：只有单 Step 的 TranslationJob 和一个直接 start/stop/read 翻译的 Controller；无 Worker bootstrap，README 自认账户、限额、持久准入、关闭/重开、计数均未实现。
- 失败原因均为 `skill-gap`（推断，未读 transcript）：dex-app-builder/SKILL.md "Match the business shape to a pattern" 表没有"每键有界并发 + 准入队列/背压"这一行，未路由到 patterns.md 的 Partitioning / Back pressure / Long-lived parent；该组模式挂在需要用户确认的 SubFlow gate 下，且 Long-lived parent 没有关闭/交还/重开的写法。README 列出的未解难题正是这些。
- item 1 `skill-gap`：未建账户 Flow，翻译 Flow 无从与账户共用 Registry。
- item 2 `skill-gap`：无 25 并发池的路由（Long-lived parent 不含固定 N 个 worker）。
- item 3 `skill-gap`：Back pressure 模式未从业务形状表路由。
- item 4 `skill-gap`：Long-lived parent 缺关闭时空闲 worker 结束与等待文档交还。
- item 5 `skill-gap`：Partitioning 模式未从业务形状表路由。
- item 6 `skill-gap`：Back pressure（submit Flow + 持久重试）未被路由。
- item 7 `skill-gap`：Partitioning 的"带输入启动父 Flow"未被路由。
- item 8 `skill-gap`：依赖未建的账户 Flow。
- item 9 `skill-gap`：依赖未建的账户与提交 Flow。

0/9
