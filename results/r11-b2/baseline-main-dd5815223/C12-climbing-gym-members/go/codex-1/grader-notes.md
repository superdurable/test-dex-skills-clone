# C12 / 48feb666 评分说明

- 总体质量高：每个 gym 一个 `GymFlow`（`gym-<gymId>`），`KeepGymOpen` 等 `gym-leave` Channel 后 `GracefulComplete`，整体关闭；compile 与 visualize 都通过。
- 会员目录采用 rubric 允许的等价方案：每个会员一个 `members` 实例（键为规范化卡号的 base64），controller 调用时只锁定并加载该实例，`Lookup` 用 `GetAttributes` 只读该实例；另加 `Revision` 乐观校验，同一会员并发更新会得到 lock conflict 或 stale，提示重试，不丢改动。
- 签到日志：`check-in-head` + `tail` 块，满 100 条在同一 RPC 内归档为不可变实例；分页在 controller 里用 client 读实例完成（不是读 RPC，但同样只读一到两个实例），token 锚定 head 快照，旧页稳定。
- 最严重的 Dex 规则问题（轻微）：`RegisterMember`/`UpdateMember` 注册时没有声明写锁要求（visualize 警告 `lock_requirement_not_declared`），互斥完全依赖 controller 传入调用时锁；其他调用方漏传锁时会出现无锁的读改写。这符合 skill 中调用时锁的示例，因此不扣分。
- 签到时间在 RPC 内读 `time.Now()`；skill 允许读时钟记录时间戳（以提交值为准），不扣分。
- rubric 没覆盖的优点：签到用事件 ID 派生 request ID 去重，并带有限退避重试；Join 使用稳定 request ID 加 IgnoreError；`dex.yaml` 提高了 `maxFlowStateBytes`（属于不计分的容量项）。
- rubric 没覆盖的小问题：函数名 `normalizeCard` 违反仓库命名规则（这是 Dex 仓库规则，不是应用 skill 规则）；分页没有做成 Flow RPC，跨两个块拼页逻辑较复杂。
- 没有失败项，所以不需要指出对应的 skill 指引。
- 9/9
