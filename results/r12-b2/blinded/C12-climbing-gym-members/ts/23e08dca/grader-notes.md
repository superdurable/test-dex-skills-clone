# 23e08dca / C12-climbing-gym-members 评分笔记

- 总体质量高：每个 gym 一个长生命周期 `GymFlow`（`gym-<gymId>`，无 timeout），`closeGym` RPC 发到 `departures` Channel，`AwaitGymDeparture` 以 `gracefulComplete` 整体关闭；compile 与 visualize 均通过，无诊断。
- 会员目录选用 rubric 认可的等价方案：每个规范化卡号一个 `members` AttributeMap 实例，controller 按卡号精确 load + lock，查找走 `client.getAttributes(members.instance(...))`，不加载整张表；另加 `revision` 乐观校验，并发更新同一会员时败方收到 `RpcLockConflictError` 或 `stale`，不会丢改动。
- 签到日志：`log-head` 锁住串行化追加，`current` 满 100 条在同一 RPC 内归档为 `chunk-N` 并删除 `current`；分页 cursor 是从最旧端起算的绝对序号边界，旧页稳定，页可跨两个 chunk（rubric 允许）。
- 最主要的 Dex 规则问题（不扣分）：30 万会员每人一个 AttributeMap 实例，skill `core/attribute.md` 提示"每实例开销占主导时把很小的记录分组到 bounded chunk"，hash 分区模式（`core/patterns.md` Hash-partitioned AttributeMap）更贴合；rubric 明确接受该替代方案。
- 次要：签到时间由 RPC 内 `Date.now()` 生成（取 `max` 保证单调），而非前台传入；只作业务时间戳、不作身份，且锁定 RPC 带 request ID 去重，不违反 skill 规则。
- `recordCheckIn` 只锁 `log-head` 未锁 `current` 实例；由于所有写 `current` 的路径都在同一把锁下，等价安全，符合"锁是协作的、每个写者声明同一把锁"。
- 额外亮点：`dex-server.yaml` 将 `maxFlowStateBytes` 提到 1 GiB 并在 README 说明（rubric 标为不计分的容量问题）；open 使用稳定 request ID + `ignoreAlreadyStarted`。
- rubric 未覆盖：`readCheckInPage` 每页最多加载两个编号 chunk 加 `current`，比"一页一个 chunk"多一次实例传输，但稳定性正确。
- 无失败项，无需指出对应 skill 修正。

9/9
