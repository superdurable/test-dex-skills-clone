# 597ce95b C18-translation-accounts 评分笔记

- 总体：TypeScript 方案，质量高。三个 Flow（`DocumentTranslation`、`VendorAccount`、`TranslationSubmission`）在同一个 Registry 里。账户用一个加锁的 `intake` Attribute 做 FIFO 等待列表加 25 个预留槽（semaphore），不是参考答案的 25 个 worker Step 加 Channel。翻译是顶层 Flow，ID 来自文档，vendor 引用是 `translationNumber`。services-log 显示 32 次 applied、1 次 duplicate，没有重复生效，也没有一个业务键用多个引用。
- objective：harness 的 visualize 结果是 `error`，原因是 harness 自己装 TypeScript 失败，`visualizeFiles` 为空，属于结果缺失。我在 scratchpad 副本上直接跑 `dexcli visualize`（v1.48.1）：三个 Flow 文件都通过，只有 2 个 `start_input_unresolved` warning，所以记为 pass。
- 第 2、4、6、7 项用的是替代机制，按评分规则 2 判通过：账户 run 不结束，close 后进入没有活动 Step 的 `closed` 阶段，等待中的 ticket 留在 Attribute 里；之后提交的新文档在同一把锁下把它重新打开（skill：long-lived run 不需要关闭重开）。submission 的拒绝用"自身 GoTo 加 Timer 退避"做持久重试，不用 Step retry policy。
- 最严重的问题（不是硬性违规）：500 个 ticket 的 JSON 数组整体放在一个 Attribute 里，每次 admit、dispatch、release 都重写整个数组。`core/data-handling.md` 提醒过这种 ever-growing array 会产生 cold blob。这里有 500 的业务上限，所以没有超限风险，但写放大明显。按 skill 的 Long-lived parent 模式用 Channel 承载等待文档可以避免。
- rubric 没覆盖的缺点：
  - 账户 Flow 只在 controller 启动时创建（`main.ts:54`）。submission 遇到账户 run 不存在时不会去启动它，只会无限重试，直到 controller 重启。
  - 槽位释放靠 `ReconcileTranslation` 用 Timer 轮询子 Flow 状态（2s 到 60s），子 Flow 完成后槽位最多晚约 60s 才回收。
  - 结果无法确认时，`HoldUnconfirmedReservation` 会占住槽位 6 小时。
  - `closed` 阶段里，一个因等待列表已满而被拒的新文档也会把 phase 置回 open（`account.ts:281`）。
- rubric 没覆盖的优点：admit 按 `ticketId` 去重；`closeIntake` 返回当前状态；stop 和 retry 都有加锁的 RPC 和明确的结果记录；vendor 调用同时设了客户端超时和 cancellation。
- 第 3 项注记：opening race 不存在，因为没有 start input 文档，admit 本身在锁内完成入队。

rubric_passed/rubric_total: 10/10
