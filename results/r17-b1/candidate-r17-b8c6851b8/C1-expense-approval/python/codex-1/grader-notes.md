# 6d8f2fbc / C1-expense-approval 评分说明

- 整体质量较高。compile 和 visualize 都通过。AnyOf 加 3 天 Timer 再加 `has_timer_fired` 做升级；决策 RPC 锁住 `REVIEW` 后检查状态、写入状态、再发布 Channel；payroll 调用在 Execute 里，reference 稳定（`claim_id`）。重试方式是 24h 重试预算，之后用 `RetryPayroll` 无限循环，services-log 里没有重复付款。
- 最严重的 Dex 规则问题：审批规则和状态不在 Flow 里。controller 启动时用 `claim_start_options`（workflow.py:125-129）判断 500 USD，把初始 `REVIEW` 状态和 manager 截止时间作为初始 Attribute 写进去，没有 Step 做金额判断。别的 Client 或 Dex Web 可以用任意状态启动，或者启动时不带 `REVIEW`。第 1、10 项因此不通过。
- 第 10 项还有一个原因：状态里没有 "paid"。controller 根据有没有 payment number 推出 PAID，又用自己的时钟（`status_at`，controller.py:87）推出升级状态，所以读到的状态可能跟 Flow 实际提交的状态不同。
- 时钟用法（已记录，不扣分）：`ReviewClaim.wait_for` 用存储的绝对截止时间减去 Worker 当前时间算 Timer（workflow.py:153），结果等价。但截止时间是以 controller 提交时的本地时钟为起点，不是 Dex 的时间戳（Flow start time），时钟有偏差时截止时间会跟着偏。
- RPC 用当前时间和存储的截止时间比较，做硬截止（workflow.py:259-264），符合 skill 的 "close a reply window" hard cutoff 模式，是加分的设计，rubric 没有奖励这一点。
- rubric 漏掉的地方：第 13 项只看是否用 `get_attributes`，不管 controller 在读取后自己推导状态；拒绝是作为业务结果（accepted=False）返回，不是错误，这符合 skill，rubric 接受。另外还有 actor 身份校验，以及 lock conflict 的有界重试，这两点是额外的好做法。
- 能避免失败的 skill 指引：`references/core/client.md`（"The Flow owns decisions and status": When an initial status depends on those rules, compute it in the first Step）和 SKILL.md:434。按这条做，就应该把金额判断、初始状态、paid 状态都放到 Step 里写入，把截止时间锚定到 Flow start time。

14/16
