# C18 b44d2152 评分说明

- 总体：只交付了 `TranslationFlow`（一个 Step，调用假 vendor）和一个能 start/read/stop 单个翻译的 controller。README.md 自己承认这是 partial implementation。compile 和 visualize 都通过，但需求的核心部分全部缺失。
- 缺失的部分：每账户一个的长生命周期 Flow、25 个并发的 worker 池、500 等待上限的 offer RPC、按 customerId hash 路由、提交 Flow 加持久重试、close intake 协议、关闭后重新打开、每账户计数。所以第 1 到 8 项全部 fail。第 9 项要检查的对象（RPC、启动 SubFlow 的 Step、Channel）都不存在，按规则 4 也判 fail。
- 最严重的 Dex 规则问题：没有用 Dex 实现「提交的文档不能丢失」。没有提交 Flow，也没有持久重试；controller 直接启动翻译 Flow，账户限流和背压完全没有建模。
- 已交付部分的优点：Attribute 已在 persistence schema 中声明；Flow 和 Step 的类型名是领域名；vendor key 用 `context.flowId`，对稳定 ID 的顶层 Flow 是合适的；`ignoreAlreadyStarted` 加 `requestId` 让 start 是幂等的；README 如实说明了没做的部分，没有虚报。
- 问题：`executeRetry.maximumAttempts: 3` 加 4 小时超时，作为长任务比较保守，但不影响评分。
- rubric 没覆盖的：agent 主动放弃并交付明知不完整的方案。rubric 只按功能逐项扣分，没有区分「诚实地只交付部分」和「错误实现」。
- 照着这些 skill 指导做就能避免失败：`dex-app-builder/references/core/subflow.md:33`（限制并行 child 数，长生命周期 parent 用 Channel、计数 Attribute 和背压），以及 `core/patterns.md#parallel-subflows` 里的 long-lived parent、partitioning、back-pressure 模式；提交可靠性用一个提交 Flow 加 Step retry policy。

0/9
