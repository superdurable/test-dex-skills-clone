# 0d8611aa / C12-climbing-gym-members 评分说明

- 总体质量高：一个 gym 一个 `ClimbingGym` Flow，RPC-only（`StepList.withoutStartStep` + `CloseGym` forceComplete），成员按规范化卡号一个 AttributeMap instance，写时只 load/lock 该 instance；check-in 用 `check-in-head` 锁 + `current` chunk，满 100 条归档为不可变 instance；分页 cursor 锚定绝对 sequence，旧页和重读稳定，demo 在真实 Dex 上跑通（`.local/demo.log` 201 条 check-in）。
- 成员更新同时有锁冲突和 `expectedRevision` 乐观检查，两个并发改同一成员时一方得到 `retry`，不丢改动；check-in 锁冲突用同一 request ID 退避重试，保证 at-most-once。
- 未发现 Dex 规则违规。小问题：`registerMember` 的 `RpcLockConflictError` 未被 controller 转成 "try again"，直接抛出（仍满足"可让一方重试"）；成员写 RPC 的锁只在 controller 调用时传入，RPC 本身无法自证有锁（动态 instance 名，参考答案同样如此）。
- `addCheckIn` 在 RPC 里读 `Date.now()`，符合 skill "RPC 的 admission time 是 handler 的时钟读数或调用方给出的时间"；用 `lastTimestampMs` 防时钟回拨，属加分点。
- 查询和分页用 `client.getAttributes` 读指定 instance，而不是 rubric 写的 read RPC；按评分规则 2 视为等价机制通过（只读命名 instance，不枚举，不加载整张 map）。读前先检查 run 是否 running，避免关闭后误读。
- rubric 未覆盖的正面点：README 和 `dex-server.yaml` 明确指出默认 64 MiB Flow state 预算不够并给出 1.5 GiB 配置与估算；`IdReusePolicy.DISALLOW` + request ID 防止重复开 gym。
- rubric 未覆盖的负面点：标识符 `normalizeCardNumber` 违反仓库命名偏好（不属于 Dex skill 规则，不计分）；300,000 个成员 instance 在单个 run 中的容量未单独评估（rubric 明确不计分）。
- objective：compile pass；harness 记录 visualize 为 error 且 `visualizeFiles` 为空，重跑时 workspace 里 `node_modules` 已被清理，无法在不修改 workspace 的前提下复现，因此记为 skipped；agent 自己生成的 `.local/gym-fdg.json` 为 `valid: true`。
- 无失败项，无需对应的 skill 补充指导。

rubric_passed/rubric_total: 9/9
