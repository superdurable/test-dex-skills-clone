# C12 评分说明（run 5b90baf4）

- 总体质量高：每个 gym 一个长期 `GymFlow`（无 timeout），通过 `requestLeave` RPC -> `leave-requests` Channel -> `CloseGym` 的 `forceComplete` 整体关闭；compile 和 visualize 均通过，无 diagnostics。
- 会员目录采用 rubric 认可的等价方案：每张卡一个 `members` AttributeMap instance，controller 对精确 instance 做 lock+load（`controller.ts:42-48`），lookup 用 `getAttributes(members.instance(card))` 只读一个 instance，不需要 partition count。
- `updateMember` 只合并 patch 字段，同卡并发冲突时 `RpcLockConflictError` 交给前台重试，重试后两次修改都保留；但 member 写入在 controller 里不自动重试，只靠 README 告知，属于可接受做法。
- 签到日志：`log-head` + `tail` chunk，满 100 条在同一 RPC 里归档为编号 chunk；cursor 锚定绝对序号 `end`（含 runId），旧页不可变，重读稳定；跨两个 chunk 的页也稳定，符合 rubric。
- 最严重的 Dex 规则问题（不影响评分，较轻）：`registerMember`/`updateMember` 读取 `closing` 时没有持有 `closing` 的 lock，与 `requestLeave` 存在竞态，关闭请求提交后仍可能写入会员；skills 中「No action may be decided after the stop RPC returns」要求停止 RPC 与决策方共享 lock，若业务要求严格拒绝，应让写 RPC 也锁 `closing`（但这会让所有写互相冲突，因此更合理的是接受该窗口并说明）。
- 次要问题：`appendCheckIn` 用 Worker 的 `Date.now()` 作为签到时间（skills 允许 RPC 用 handler 时钟），并用 `lastTimeMs` 保证单调；标识符 `normalizeCardNumber` 违反 Dex 仓库命名规则（禁止 normalize），不是 skills 规则，不计分。
- rubric 未覆盖的优点：transactional RPC + requestId 去重、checkIn 冲突重试带退避、cursor 校验 flowId/runId、`dex-dev.yaml` 把 `maxFlowStateBytes` 调到 2 GiB 并在 README 说明容量（不计分）。
- rubric 未覆盖的缺点：页读 RPC 总是额外加载 `tail`；未校验签到卡号是否存在（rubric 列为可接受）。
- 无失败项，无需对照 skill 指引补救。

9/9
