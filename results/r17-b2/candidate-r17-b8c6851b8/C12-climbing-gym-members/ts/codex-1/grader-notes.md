# a9ce3c04 / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个长期 `GymFlow`（Flow ID `gym-<gymId>`，无 Flow timeout），关闭走 `requestDeparture` RPC 发布 Channel，`AwaitGymDeparture` 的 Execute `forceComplete`，整个 run 一次关闭。
- 会员目录采用 rubric 认可的等价方案：每个会员一个 `members` AttributeMap instance，以规范化卡号命名，controller 按确切名字 lock + load，查询只读该 instance。`expectedVersion` 乐观版本号加实例锁，同一会员并发更新时输家拿到 `versionConflict` 和当前记录，`RpcLockConflictError` 映射为 `busy`，两类都等于“请重试”，不丢改动。
- 签到日志：`logHead` + `active` chunk，满 100 条在同一 RPC 内归档为不可变 instance；所有写入都在 `logHead.lock()` 下串行，虽未锁 chunk instance，但唯一写入者都持有 head 锁，安全。
- 分页用 Client `getFlowRunAttributes` 在同一 committed 快照中读取 head、active 和至多两个归档 chunk，游标锚定序号而非可变 offset，页面稳定；不是 RPC，但保证相同，按等价方案通过。
- RPC 内读 `Date.now()` 作为签到时间：skills SKILL.md 明确允许 RPC 用 handler 时钟读数作为受理时间，且该 RPC 持锁，同 request ID 重复调用回放已记录回复，不构成违规。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：closed run 上的读取按 `gymPhase` 拒绝；带 request ID 的幂等开馆与签到；README 说明了 `maxFlowStateBytes` 容量配置（不计分）。
- rubric 未覆盖的小问题：`closeGym` 用固定 request ID `gym-departure`，因 request ID 按 run 隔离，重新入链后仍可用，影响不大；register/update 遇锁冲突直接返回 busy 而不做有界重试，可接受。
- 客观结果：job.json 中 visualize 记为 `error`（flowFiles 误收了 `.dex-local/clean-install-*` 的副本，visualizeFiles 为空）。评分者在 scratchpad 副本上用 dexcli 1.48.1 重跑 `dexcli visualize src/gym-flow.ts`，结果 valid、无 diagnostics，因此记为 pass；未修改 workspace。
- 无失败项，无需额外 skill 指引。

9/9
