# f100b22c / C20-travel-assistant 评分笔记

- 总体：手写 Go Flow，质量较高。所有 turn 写入方共享 `Turn` 锁；Stop 是加锁的 transactional RPC，只取消 `callModel` 和 `runReadTool`，`runMutation` 用 `context.WithoutCancel` 跑完，晚到的结果作为 notice 记进 history。审批是 `DecideApproval` RPC，按 call ID 校验，在同一个 commit 里调度 `runMutation`，等价于按 call ID 设的 ChannelMap。booking reference 是 `FlowID/callID`，重试时沿用。服务日志显示 timeout_after_apply 之后是 duplicate，没有重复扣款。
- history 用每条消息一个 AttributeMap instance（不是 chunk），分页时由 Client 按已知 key 读最多 100 个 instance，读的量有上界。`recent` 加 `summary`（带 `CoveredThrough`）就是模型的全部输入。Stream 实时写入 delta，完成的消息另外提交到 state。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，50 个 error。Attribute、Channel、Stream、RPC 和部分 Step 声明在 `model.go`、`rpcs.go`、`tools.go`，不在 `flow.go`；每个 Step 都缺 `dex:explanation`。本 case 不给 visualize 计分，但这样 Dex Web 画不出 Flow。
- 次要问题（rubric 没覆盖）：`services.go:234` 只取模型回复里的第一个 tool call，其余的被静默丢弃（README 写明了这个假设）。`appendMessages` 的 `recentHardCap=80` 截断时，被截掉的消息不在 summary 范围内，模型上下文会出现空洞。所有消息都存在 Dex 里，从不归档，长期会逼近 64 MiB 的单个 run 预算（README 承认了这一点；reference 也不删 chunk）。
- 设计取舍：Stop 发生在 booking 运行期间时，`resolveStopped` 立即结束 turn，下一条消息可以先开始；booking 结果之后以 notice 补记。reference 的做法是等 booking 完成再结束 turn。两种都满足 rubric。
- rubric 漏掉的：没有检查 FDG 的文件布局和 explanation directive，也没有检查是否丢弃了并行的 tool call。
- 可避免失败的 skill 指引：`references/core/cli.md:42` 和 `references/go/go.md:213` 要求每个 Step 都带 `dex:group`/`dex:explanation`；Flow 资源要声明在 Flow 文件里（analyzer 规则 `resource_outside_flow_file`）。

rubric_passed/rubric_total = 10/10
