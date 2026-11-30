# 09aaea29 / C12-climbing-gym-members 评分笔记

- 总体质量高：每个 gym 一个长生命周期 `GymFlow`（`gym-<gymId>`，无 timeout），关闭走 `CloseGym` RPC + `gym-departure` Channel + Step `GracefulComplete`，整体作为一个单元关闭；compile 与 visualize 均 pass。
- 会员目录采用 rubric 认可的等价方案：每张卡一个 AttributeMap instance，controller 按 canonical card 精确 load + lock（`gym/controller.go:165-169`），没有 scan；`canonicalCard` 在 controller 与 RPC 两侧共用。
- `UpdateMember` 用字段 patch，同卡并发时一方得到 `ErrMemberBusy` 重试，重试后不丢另一方的修改；request ID 保证丢失响应后可重放。
- 签到日志：`log-position` 状态 Attribute + `tail` chunk + 按序号命名的不可变 sealed chunk，满 100 条在同一 RPC 内封存；分页 cursor 锚定绝对 append 序号和 enrollment epoch，旧页稳定。
- 最严重的 Dex 规则问题（不影响评分）：`members` 写锁只来自调用方的 `RPCInvokeOptions.LockAttributeMapInstances`，Attribute 定义没有声明 `dex.WritesRequireAttributeLock` 之类的写锁要求（visualize 报 3 个 `lock_requirement_not_declared` warning），将来新调用方漏传锁就会出现无锁 read-modify-write。
- 次要问题：`RegisterMember`/`UpdateMember`/`RecordCheckIn` 读取 `gym-lifecycle` 时不加锁，而 `CloseGym` 加锁，关闭与写入并发时仍可能接受一次写入（README 说明为"已接纳的操作可完成"）。
- 查找与分页用 Client `GetAttributes` 读指定 map instance 而非 RPC，保证相同（只加载目标 instance），按规则 2 判为等价通过。
- rubric 未覆盖：check-in 时间由 RPC 内 `time.Now()` 读取（skills 允许 RPC 读时钟，并以 `LastMicros` 保持单调）；把 `maxFlowStateBytes` 提到 2 GiB 并写明容量预算（不计分）；workspace 下残留 `.local/verification` 二进制与状态，但已被 `.gitignore` 忽略。
- 若遵循 skills 中 `dex-app-builder/references/go/primitives.md` 的锁规则并按 visualize 提示声明写锁要求，可消除上述 warning；无失败项。

rubric_passed/rubric_total: 9/9
