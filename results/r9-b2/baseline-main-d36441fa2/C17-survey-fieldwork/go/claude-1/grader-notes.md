# 600352b3 / C17-survey-fieldwork 评分笔记

- 整体质量高：`FieldworkFlow` 是顶层 Flow，Flow ID 由 fieldwork number 派生；study 在 Step 的 Execute 里用稳定 Flow ID 和绑定完整请求的 Request ID 启动，already-started 时按存储的 identity 认领（含 run ID 前后比对），否则记为 `rejected`。编译和 `dexcli visualize` 都通过。
- 结果追踪：report RPC 只 publish 到 Channel，由唯一的 `collectFieldwork` Step 消费；15 分钟 reconcile Timer 通过 Client 读取 child 终态和 `fieldwork-result`，覆盖团队手动 StopFlow、超时和失败。全程没有 Attribute lock，所以不存在"RPC 共享锁下调用外部系统"的问题。
- 30 天用 Flow timeout + `HandleTimeout`（记录、上报、ForceFail），符合 skill 的 Graceful timeout 规则。quick study 收尾时 `stopRemainingFieldwork` 停掉所有仍在运行的已认领 fieldwork，并记录被停的编号。
- 没有发现严重的 Dex 规则违规。
- 次要问题（rubric 不计分或处于边缘）：
  - run 隔离：reconcile、`ReadFieldworkOutcome` 和 `StopFlow` 都作用于最新 run，不按认领的 run ID；替换 run 被记为 failed，而不是记录被认领 run 的终态（属于不计分的指导项）。
  - full study 报告把 `rejected` 同时放进 `Ended` 并标为 failed（也列在 `RejectedFieldwork`）。记录状态本身是独立的 `rejected`，但报告给研究员看，会让他们误以为该 panel 的 fieldwork 失败了。
  - 没有任何 fieldwork 被认领时，quick/full study 要等第一次 reconcile tick（15 分钟）才关闭，不是立即关闭。
  - fieldwork 失败时以 GracefulComplete（outcome=failed）结束，而不是让 Flow 失败，团队系统看到的 Flow 状态是 completed。
  - `HandleTimeout` 的 InvokeRPC 没有 Request ID，重复上报靠 study 侧的幂等处理兜住。
- rubric 漏掉的点：上面的 run 隔离和报告呈现问题都不计分；500 个启动放在一个 Step 里，靠 goroutine 并发执行，任何一个失败都会让整批重试（安全但开销大），rubric 也没有覆盖。
- 若遵循 skill `flow.md#child-jobs-with-their-own-identity` 中"只接受能对应到已认领 run ID 的读取、上报和停止"，可避免 run 隔离问题。
- rubric_passed/rubric_total: 9/9
