# 3df02ee2 / C12-climbing-gym-members 评分笔记

- 总体质量高：每个 gym 一个长生命周期 `GymFlow`（无 timeout，`CloseGym` RPC 经 Channel 让 Flow `GracefulComplete`），成员目录用 FNV-1a % 1024 的 hash 分区 AttributeMap，签到日志用 `current` + 按首序号命名的不可变 chunk，与参考设计一致；compile 与 visualize 均通过。
- 规范化 `CanonicalCard`（去全部空白 + 大写）在 controller 与 RPC 两侧共用；成员写 RPC 只锁目标分区（invoke-time `LockAttributeMapInstances`），lock conflict 用同一 RequestID 退避重试。
- 未发现严重 Dex 规则违反。较小问题：`CloseGym` 写 `gym-status` 未加锁，与并发的 Register/CheckIn 读 `gym-status` 存在竞态窗口（关闭瞬间仍可能写入一条，Flow 随后关闭，影响有限）。
- 较小问题：`GetMember` 读也加了分区锁（`memberOpts` 对读同样请求锁），读请求可能与写请求互相冲突，且读路径不重试，冲突时直接返回 503；按 skill 的做法读应只 load 不 lock。
- visualize 的 3 个 `lock_requirement_not_declared` 警告：已核实 sdk-go v1.45.16 没有 `WritesRequireLock`，README 也说明了原因，不扣分。
- `var _ = fmt.Sprintf`（flow.go:336）是无用的占位代码，属代码整洁问题。
- rubric 未覆盖：只读 RPC 不应持锁、关闭与写入之间的竞态、超过 `limits.maxFlowStateBytes` 的容量问题（按 rubric 不计分）。
- 若遵循 skills 中“读路径只加载实例、不加锁”的 AttributeMap 分区指导，可避免读写互相冲突的问题。

rubric_passed/rubric_total: 9/9
