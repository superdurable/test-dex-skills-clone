# 53b696e7 评分说明

- 整体质量：四个里最好。Flow 结构清楚，用 STATE 锁让 RPC 和等待 Step 有确定的先后顺序；付款引用是 claim number，重试三天，controller 用 Client API 启动、调 RPC、读 Attribute。
- 第 2 项不过：`run_scenarios.py:43` 用 `manager_deadline=timedelta(seconds=4)` 缩短业务期限来测升级。skill `patterns.md` 的 deferred choice 一节要求用 Client 跳过 Timer，不能缩短业务期限。
- 第 2 项的机制差异（不扣分）：`AwaitManagerDecision.execute` 不调 `has_timer_fired`，而是在 STATE 锁下看状态是否仍是 PENDING_MANAGER。RPC 在同一个提交里先写状态再发消息，所以和显式检查 Timer 的保证相同。不过它偏离了 `patterns.md:528`「在 Execute 里显式检查 Timer」。
- 客观检查：visualize 报错 `hidden_dex_decision`（`expense_claim_flow.py:142`），原因是 Execute 通过 `_next_after_decision` helper 返回 decision。`dex-app-builder/references/fdg-authoring.md` 的诊断表写明「Return Dex decisions directly from Step methods」，照做就能避免。
- rubric 没覆盖的问题：
  - `decide_as_finance_director` 不校验决策人身份，任何人都能以财务总监的角色决策。
  - `PayClaim` 在 payroll 调用期间持有 STATE 锁，最长 60 秒，这段时间读写 STATE 的 RPC 会遇到锁冲突。
- rubric 没覆盖的优点：用 `wait_for_step_completion` 确认路由已提交；用 `StartFlowOptions.with_attribute` 只写入输入数据 CLAIM，状态仍由 Step 写。

rubric_passed/rubric_total: 15/16
