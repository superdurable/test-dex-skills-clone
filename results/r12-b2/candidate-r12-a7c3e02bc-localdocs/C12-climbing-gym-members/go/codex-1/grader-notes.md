# 83b1b592 / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期 `GymFlow`（Flow ID 取自 gym ID，无 Flow timeout），关闭走 `RequestDeparture` RPC + `departure` Channel + `CloseGym` 优雅完成；编译和 `dexcli visualize` 均通过（仅 4 个 `lock_requirement_not_declared` warning）。
- 会员目录用 rubric 认可的等价方案：`members` AttributeMap 每个会员一个 instance（以规范化卡号命名），controller 在调用时对该 instance 同时 lock 和 load（`selectMemberForWrite`），查询只读该 instance；第 5 项按不适用通过。
- 并发更新：同卡号的 lock 冲突映射为 `ErrBusy`，另有 `ExpectedRevision` 乐观校验返回 `stale_member`，两种情况都会告知重试，不丢更新。
- 签到日志：`check_in_position` 状态 Attribute + `tail` 当前 chunk，满 100 条在同一 RPC 内写入不可变 chunk instance；`RecordCheckIn` 锁 `position` 串行化追加，controller 带 RequestID 对冲突做有界退避重试。
- 分页由 controller 用 `GetAttributes` 精确读取 tail 和最多两个归档 chunk，cursor 冻结最高序号，重复读稳定；rubric 写的是「paged read RPC」，这里用 client 读代替，按评分规则 2 视为同等保证通过。
- 最严重的 Dex 规则问题：无实质违规。小瑕疵：`RegisterMember`/`UpdateMember`/`RecordCheckIn` 只读 `lifecycle` 而不锁它，与 `RequestDeparture` 并发时理论上可在 closing 标记同一时刻提交一次写入；visualize 对 `lifecycle`、`members`、`check_in_*` 的未声明锁要求给出 warning，未用 `dex.WritesRequireLock()` 显式声明。
- rubric 未覆盖的优点：`RecordCheckIn` 用 Worker 时钟但保证时间戳单调不减；关闭后读写全部拒绝并有端到端验证脚本；README 说明了把 `maxFlowStateBytes` 提高到 8 GiB 的容量取舍（不计分）。
- rubric 未覆盖的不足：分页的第一次和第二次 `GetAttributes` 不是同一 commit，依赖「归档 chunk 不可变」保证一致，逻辑正确但较隐晦；关闭的 RequestID 是常量 `close-gym`，依赖 request ID 按 Flow 作用域。
- 如遵循 skills `core/attribute.md` 关于在 Attribute 定义上声明写锁要求的指引，可消除 visualize warning。
9/9
