# 170772f9 / C12-climbing-gym-members 评分说明

- 总体质量：好。一个 gym 一个长期 Flow（`GymFlow`，无 timeout，`StopFlow` 整体关闭），成员按 SHA-256(规范化卡号) 一人一个 `members` AttributeMap 实例，controller 按精确实例名 load + lock；签到日志用 `log-state` + `checkin-chunks` 的 `current` 与按首序号命名的归档块，分页按 high sequence token 读取，稳定。compile 和 visualize 均通过。
- 选用了 rubric 第 2 项允许的「每成员一个实例」等价方案，第 5 项因此按不适用通过；并发同一成员时锁冲突 + `Revision` 乐观校验（gym.go:120）双重防丢更新，满足「可让其中一方重试」。
- 最严重的 Dex 规则问题（轻微）：成员写锁只在 controller 的 `RPCInvokeOptions.LockAttributeMapInstances` 里指定（main.go:39），`RegisterMember`/`UpdateMember` 的 RPC 定义不声明锁要求，visualize 给出 `lock_requirement_not_declared` 警告；绕过该 controller 的调用者会做无锁读改写。不过已发布 sdk-go v1.45.16 没有 `WritesRequireLock`，此写法正是 skills `references/go/patterns.md`「Partitioned AttributeMaps」和 `primitives.md` 给出的模式，不算违规。
- rubric 没覆盖的优点：开 gym 用稳定 RequestID + IgnoreError 幂等；写 RPC 都带 RequestID；签到时间由 controller 传入，Flow 不读时钟；README 说明了 64 MiB `maxFlowStateBytes` 容量限制。
- rubric 没覆盖的缺点：`maxCheckins = 10000000` 硬上限达到后拒绝签到（业务上「数百万」可接受，但是一个人为截断）；签到共享一把锁，高并发下吞吐受限（controller 已重试锁冲突）；分页一页可跨两个块，比参考多 load 一个实例；`StopOptions{}` 默认是协作取消而非 graceful complete，run 以 canceled 结束。
- 未失败任何项，无需引用 skill 修正建议。

rubric: 9/9
