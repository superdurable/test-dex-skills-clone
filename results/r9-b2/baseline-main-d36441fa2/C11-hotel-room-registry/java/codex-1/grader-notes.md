# C11 ac903cd8 评分说明

- 整体质量较高：每个房间一个长期 Flow（`room.<hotel>.<room>`，校验字符集排除了 `.`），无锁的首个 Step 调用 property 系统并在同一次提交中保存 `state` 和 `revision=1`，controller 用 `waitForAttributeMatch(revision > 0)` 提前返回；Request ID + `DISALLOW` + `FlowAlreadyStartedException` 实现同参幂等、异参拒绝；RPC 加 `state` 锁并做 expected-revision 检查，锁冲突报"重试"；revision 在每次状态变化的同一提交中递增，屏幕用 revision 水位等待。
- 最严重的 Dex 规则问题（item 5 失败）：`ProvisionKeyCards` 的 `executeMethodTimeout` 和 `heartbeatTimeout` 都只有 4 分钟（`RoomFlow.java:161-162`），而需求说 key-card 设置"需要几分钟"且没有上限；stub 把延迟限制在 180 秒以内（`Main.java:184-187`），等于按自己的超时反推"健康调用"的范围。真实设置若需 4-7 分钟，每次 attempt 都会被 heartbeat/method 超时切断，重试 1 小时后 Step 失败，key-card 结果永远写不进房间。
- 遵循 `dex-app-builder/SKILL.md` 中 "Silent calls need a higher heartbeat timeout"（把 heartbeat timeout 设在最长静默间隔之上并留余量）以及 stand-in 保持真实调用的超时这两条，就能避免该失败（参考答案用 15 分钟）。
- 两个 stub（`Function<String,String>`）都没有客户端超时；Java 阻塞调用无法观察取消，rubric 建议设置但不计分，在此记录。
- rubric 未覆盖的点（偏正面）：所有字段投影成一个 `state jsonb` 列而不是逐字段 Attribute/列，分析员需用 JSON 运算符查询（README 给了示例 SQL），满足业务但不如逐列投影直观；额外提供 `republishRoom` RPC 在投影写入丢失后重新发出快照而不改 revision，属于贴心的运维补充。
- rubric 未覆盖的点（中性）：`RegisterRoom` 写 `state` 时不持锁，但此时 RPC 看到 `state == null` 只返回 `REGISTRATION_PENDING` 不写入，因此没有竞态；`deadEnd` 后 Flow 保持开放可接收 RPC，符合 skill 中 DeadEnd 语义。
- 客观检查：compile pass，visualize pass（0 errors，0 warnings）。

9/10
