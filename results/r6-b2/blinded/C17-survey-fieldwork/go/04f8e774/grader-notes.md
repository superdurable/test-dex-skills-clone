# 04f8e774 / C17-survey-fieldwork 评分笔记

- 整体：Go 单文件 `main.go`，选了 rubric 认可的「顶层 fieldwork Flow + 父 RPC 发 Channel」设计。启动幂等（稳定 Flow ID、RequestID、IDReuseDisallow、IgnoreError），设了 30 天 timeout 和 `HandleTimeout` 回报，有 `StopFieldwork` RPC 让被停的 fieldwork 也能回报；quick study 达到 quorum 后逐个 `StopFlow` 剩余 fieldwork，并对账出 ended 和 stopped。编译通过；`dexcli visualize` 失败只是因为两个 Flow 放在同一个文件（`multiple_flows`，自带的 `check.sh` 加了 `--flow` 能渲染）。
- 最严重的 Dex 规则问题：没有对账 Timer。full study 只靠子 Flow 主动回报：fieldwork 若被 Client `StopFlow` 直接停掉（例如 Dex Web 的 Stop），或因重试耗尽而失败，就不会回报，study 会一直开着。skill `flow.md#child-jobs-with-their-own-identity` 写明：自己失败或被 StopFlow 停掉的子 Flow 不会回报，需要 recovery Step 或父 Flow 的 reconcile Timer。
- 次要问题 1：`deliver` 在同一个 Execute 里写 outcome Attribute 并同步调用父 RPC，Attribute 还没提交，回报就先到了父 Flow。为此 `awaitJobs.Execute` 每收到一条消息都要阻塞调用 `WaitForFlow`（不设 RequestTimeout），`stopJobs` 也一样。skill 要求拆成 outcome Step 和 report Step 两步，report 带 `report:<child Flow ID>` 的 Request ID，照做就不需要这种阻塞等待。
- 次要问题 2：panel service 报错时直接转成 Failure 结果，没有经过 Execute 重试（只问一次）。`retry-fieldwork` 用新编号启动时清空了 `StudyID`，study 不会知道重试结果（rubric 不评分）。
- 次要问题 3：`stopJobs` 在一个 Execute 里串行执行最多 250 次 `StopFlow` 加 `WaitForFlow`。可以重试、结果幂等，但单次执行可能很长。
- rubric 没覆盖到的（好）：给子 Flow 加了 stop RPC，并实现了 `HandleTimeout` 回报，正好对应 skill 里「被停的子 Flow 仍要回报」的规则；去重按 fieldwork 编号做，重复回报不会多算。
- rubric 没覆盖到的（坏）：上面说的缺少 reconcile Timer，以及在 Execute 里阻塞等待别的 Flow；第 4 项只要求「durably 等待」，没有检查子 Flow 不回报时会怎样。
- 若遵循 skill：`flow.md` 的 reconcile 规则（DescribeFlow 后再读 outcome，加 reconcile Timer）可以避免 full study 卡住；outcome/report 两步的模式可以去掉 `WaitForFlow` 阻塞；每个 Flow 一个文件可以避免 visualize 失败。
- rubric_passed/rubric_total: 9/9
