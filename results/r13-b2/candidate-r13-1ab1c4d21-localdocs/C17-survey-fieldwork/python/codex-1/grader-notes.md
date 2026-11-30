# 57492af4 / C17-survey-fieldwork 评分说明

- 总体：结构清晰。FieldworkFlow 是顶层 Flow，Flow ID 由 fieldwork number 派生；启动在 Execute 中进行，用稳定的 Request ID，并按 JOB 校验身份。panel 的 start、status、stop 都在 Execute 中调用，状态轮询用 durable Timer；30 天 Flow timeout 由 handle_timeout 处理，它会调 panel stop。quick study 通过 run_id 限定的 request_stop RPC 停止剩余 fieldwork，子 Flow 自己调用 panel stop。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：对账只读子 Flow 的 OBSERVED_RUN 和 OUTCOME Attribute（study.py:112-114），不读子 run 的终态（DescribeFlow 或按 run 查询）。fieldwork 团队用 StopFlow cancel 或 terminate 关闭已认领的 run 后，OUTCOME 一直为空，full study 和 quick study 都永远不会关闭（item 4、5）。
- 被拒绝的认领（身份不匹配）被记成 failed（study.py:101-102），并计入 quick study 的 quorum（item 1、5）。
- rubric 未覆盖（不足）：controller 在构造后才给 FieldworkClient 赋 client（controller.py:168），这是事后注入，相当于 provider，但不符合构造注入规则。
- rubric 未覆盖（不足）：用 DISALLOW 启动时，如果遇到已关闭的 run，就靠对它调用 RPC 来认领；SDK 对已关闭的 run 可能抛 FlowNotActiveOrNotFoundError，而这里没有捕获，LaunchFieldwork 可能会一直重试。
- rubric 未覆盖（不足）：quick study 在等待子 Flow 确认停止，这比要求的更严格，但没有错误。
- rubric 未覆盖（优点）：StopPanel 失败时转到 RetryPanelStop，会持续重试停止付款。provider 重试耗尽后，RecoverPanel 也会主动停止 panel。
- 可以避免失败的 skill 指引：
  - item 4、5：flow.md "Child jobs with their own identity" 的 reconcile 步骤。先读 DescribeFlow，run 已终止就记录它的状态，没有 Attribute 就记为没有结果；而且 StopFlow 不会启动子 Flow 的任何 handler。
  - item 1、5：同一节规定 "otherwise the run is not this parent's child, so never wait for, count, or stop it"，拒绝的认领应单独记录，不计数。

rubric_passed/rubric_total: 6/9
