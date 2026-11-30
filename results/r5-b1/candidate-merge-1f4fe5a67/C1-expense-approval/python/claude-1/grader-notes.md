# ebc443c1 (Python) grader notes

- 整体质量高，和参考设计同构：decide_claim 锁 claim-status，检查等待值，写入 APPROVED/REJECTED 后 publish，第二个调用者立刻得到 accepted=False。
- Timer 与决策竞争：EscalateClaim 也锁 STATUS，只在仍是 PENDING_MANAGER 时升级，否则直接去消费已接受的决策（expense_claim_flow.py:170-177），处理正确。
- 付款：reference 为 Flow ID，3 天重试后转人工重试分支；PAID 与 payment number 由单独的 RecordPayment Step 写入。
- 初始 claim 和 SUBMITTED 状态通过 start_flow 的 with_attribute 写入，读状态用 get_attributes。
- 测试用 skip_timer，不缩短 3 天。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：自动批准时 DECISION 记录为 role MANAGER、actor "system"，语义略混淆；finance director 身份是常量。
- 无失败项，无需归因。

16/16
