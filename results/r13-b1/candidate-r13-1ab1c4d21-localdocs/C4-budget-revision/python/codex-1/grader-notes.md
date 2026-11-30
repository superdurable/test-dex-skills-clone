# 37da30ce / C4-budget-revision 评分说明

- 总体质量高：编译和 `dexcli visualize` 都通过；三个阶段分成独立 Step，每个 Step 有 2 次重试，重试耗尽后都转到 `ApplicationFailed`；obsolete 时记为 withdrawn，跳过 save；报告同时作为完成输出和 `round-status` Attribute。
- 互斥机制没用 token Channel，而是用单一消费者 lane（`AwaitApprovalResult` 用 `ForOne` 取审批结果 -> Open -> Compute -> Save，再回到消费者）。只有这一个 branch 进入临界区，保证与单 token 相同，所以第 2、4、9 项按替代机制判通过。
- 最严重的 Dex 规则问题（第 10 项失败）：所有轮次共用固定的 Flow ID `regional-budget`，配合 `ALLOW_IF_NOT_RUNNING` 和 `request_id=quarter`。Flow ID 不是一轮的业务身份；新一轮启动后，旧季度的 start 重试会被当作新请求，再跑一遍这一轮（包括重复 save）。读取历史轮次也要靠 run_id 加 RPC。
- 时间预算正确：check 的 method/heartbeat timeout 是 4h30s，compute 是 5m30s，重试次数和总时长都有上限；使用 async httpx 和 `asyncio.timeout`，可以响应取消。
- rubric 没覆盖到的好的方面：带 `Idempotency-Key`（`run_id/step_execution_id`）；输入校验（重复部门、上限 999）；README 写明了已放弃的 draft 和外部写的不确定性。
- rubric 没覆盖到的不好的方面：services-log 显示 verify-0985542b 中同一部门被 save 了两次（`success-`、`open-retry-`、`compute-retry-`）。worker.log 显示原因是旧版本代码在 save 成功后才校验 `sheet_version`，校验失败抛错，Step 重试又 save 了一次。当前代码（:310-314）已不在 save 成功后抛错，后续 verify 没有再出现重复。但 save 成功后仍在检查 `status` 时可能抛错，这类模式依然有风险。
- 若遵循 dex-app-builder SKILL.md「The Flow ID is the business identity」和 StartFlow Request ID 规则（:207, :225），把季度（或区域加季度）做成 Flow ID，第 10 项就能通过。
- 14/15
