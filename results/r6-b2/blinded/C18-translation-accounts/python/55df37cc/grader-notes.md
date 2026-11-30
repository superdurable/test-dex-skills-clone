# 55df37cc / C18-translation-accounts 评分笔记

- 总体：解答只交付了一个独立的 `TranslationFlow`（`translation.py`）和操作单个翻译的 CLI（`controller.py`），README.md:3 自己承认是 "partial implementation"，没有实现账户协调和持久提交。compile 和 visualize 通过，但核心业务需求全部缺失。
- 最严重的问题：缺少每账户一个的长生命周期 account Flow，导致 25 并发上限、500 等待上限、客户到账户的稳定哈希路由、提交 Flow 的持久重试、关闭与重开、每账户计数全部没有实现；按评分规则 4，依赖该 Flow 的条目全部失败。
- 已交付部分质量尚可：vendor 调用在 Execute 中、幂等键用 Flow ID（`translation.py:37`），失败后 `on_execute_failure_proceed_to(AwaitTranslationRetry)` 进入等待人工重试，Attribute/Channel 都在 persistence schema 中，RPC 只 publish。item 9 判失败是因为它考察的范围（启动 SubFlow 的 Step、读 Channel 大小的 submit RPC、等待 Channel 的声明）都在缺失的 account Flow 上，已交付的 Flow 本身没有违规。
- 解答在 README.md:9 写出了正确的完整设计思路（稳定版本化哈希、提交 Flow 持久重试、25 槽位 + 500 队列、关闭与准入串行、未开始的文档持久交回），说明 agent 理解需求但没写出代码，属于"停在半途"。
- rubric 遗漏：没有对"只交付部分并在 README 中声明"这种情况给出明确处理；也没有考察 controller 是否触发每个用户动作（本解答缺少 submit、close、per-account read）。
- 可避免失败的 skill 指导：`dex-app-builder/references/core/patterns.md` 的 "Long-lived parent"（第 212 行，固定 worker 池 + Channel `ForOne` + 关闭通知）、"Partitioning"（第 264 行，稳定哈希选账户）、back-pressure（submit RPC 检查 Channel 大小并拒绝），以及 `references/core/subflow.md:40` 的 SubFlow reuse policy（重开时用 ALWAYS_RESTART）。照这些模式写即可覆盖 item 1-9。
- 结果：0/9
