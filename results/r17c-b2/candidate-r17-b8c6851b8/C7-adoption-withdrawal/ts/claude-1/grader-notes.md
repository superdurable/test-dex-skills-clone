# 3677934f / C7-adoption-withdrawal 评分笔记

- 总体：质量较高但设计偏离常规。没有用 SubFlow 和 Channel，而是用 Client 启动顶层 `HomeVisitFlow`（Flow ID = 访问编号），再由一组共享 `stageAttr.lock()` 的 RPC（`recordVisitResult`、`decide`、`withdraw`）组成状态机，用 `cancelingSteps`/`nextSteps` 推进。按定义 (a)，先提交的请求生效，README 写明了这一点。
- 访问 Flow 调用服务的方式正确：reference 为 `<flowId>:<runId>`，重试时不变；Timer 退避轮询；`stopVisit` RPC 转到 `CancelVisit`，无条件取消；21 天 Flow timeout 用 HANDLER policy，超时也会取消。服务日志中没有重复的 apply，也没有一个 key 用多个 reference 的情况。
- 最严重的 Dex 规则问题（第 6 项失败）：申请的 run 永远不会结束。所有分支都以 `deadEnd` 结束，或者只改 Attribute，README 也明说 "the application Flow stays open"。按 skill（core/step.md：没有 GracefulComplete 时，DeadEnd 后的 Flow 会一直保持运行），撤回、批准、拒绝都不会成为 run 的结果，申请 Flow 也没有 timeout，会一直开着。
- objective：compile pass；`dexcli visualize` 在 job.json 中为 error，且 visualizeFiles 为空，记为 fail。原因可能和依赖 `typescript ^7.0.2` 有关，未验证。
- rubric 没覆盖的好处：`StopVisit` 先用同一个 requestId 幂等地 `startFlow`，能处理"撤回时访问还没启动"的情况；处理了合作方直接启动同一访问编号的冲突；visit 结果回报丢失时有 5 分钟 reconcile 兜底；controller 也提供直接启动和停止访问的接口。
- rubric 没覆盖的问题：`AwaitVisit` 和 `StartVisit` 从自己的 Execute 调用本 Flow 的 RPC，而这个 RPC 又会取消调用它的 Step，绕且难读；`AwaitVisit` 每 5 分钟和 `PollVisit` 的循环在 21 天内会产生几千次 Step 执行；`stopped-visit-number` 在停止生效前就写入了。
- 第 3、4、7 项按"不同机制、相同保证"判为通过：撤回和决定用加锁的短 RPC 直接记录结果（SKILL.md 的 "Serialize concurrent read-modify-write RPCs" 认可这种默认做法）；停止访问用 RPC 加 service cancel，代替 `StopFlow` 加 cancel。
- 怎样避免失败：照 skill 中 DeadEnd 与 GracefulComplete 的规则（core/step.md，"Without a pending GracefulComplete, a Flow with no active Steps keeps running"），以及 cancel-with-child-flows 模式，在撤回或决定提交后启动一个关闭 Step，用 `forceFail`/`gracefulComplete` 结束 run（状态 Attribute 在 run 关闭后仍可读）。

13/14
