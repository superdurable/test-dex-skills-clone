# 4f89a3c0 / C4-budget-revision 评分说明

- 总体质量高：并行审批（go_to_many）、三个独立的 spreadsheet Step（各 2 次尝试、失败 proceed-to ApplicationFailed）、obsolete 记为 withdrawn 且跳过 save、报告既是 completion output 又是 Attribute，controller 用 wait_for_flow + single_output 读取。
- 互斥没有用 reference 的 token Channel，而是一个单消费者 Step 链（NextApproval 从 APPROVALS Channel 逐个取审批结果，依次 open/compute/save，再经 ContinueRound 回到 NextApproval）。链上每个 Step 只走向一个下一步，同一时刻最多一个调整处在 open 与 save 之间；这是正确的 Dex 设计，保证相同（持久、无竞争、失败或撤回都会放行），所以第 2、4、5、7、9 项按替代机制判通过。
- 最严重的 Dex 规则问题：controller.py:44 所有轮次共用常量 Flow ID `regional-budget-revision`，配合 ALLOW_IF_NOT_RUNNING，季度只放在 request_id。Flow ID 应是业务身份（一轮），现在无法按季度定位某一轮；较新的轮次启动后，再提交旧季度会新开 run，而 idempotency key 含 run_id，会重复对 spreadsheet 写入。第 10 项判失败。
- 时间预算正确：审批 Step 的 method/heartbeat timeout 为 4h30s，compute 为 5m30s，重试有界；异步 httpx 调用同时有 asyncio.timeout 和客户端 timeout，可被取消。
- 服务日志：applied_more_than_once 和 several_references 都为空；idempotency key = sha256(run_id, path, department)，同一 run 内重试不会重复生效。
- rubric 没覆盖的优点：controller 校验输入（季度格式、部门去重、金额有限）；审批失败也计入报告（failure_stage=approval）；worker slots 与 MAX_DEPARTMENTS 对齐。不足：approval 失败的部门没有开始/结束时间（合理，因为从未进入应用阶段）。
- rubric 没覆盖的风险：单消费者设计把"取下一个结果"和"判定结束"放在同一链上，依赖报告 Attribute 中部门名唯一；controller 已去重，但 Flow 本身没有校验重复部门。
- 若遵循 skills 的 "Starting a Flow and ID reuse"（"The Flow ID is the business identity"）把季度（和地区）放进 Flow ID，第 10 项即可通过。

14/15
