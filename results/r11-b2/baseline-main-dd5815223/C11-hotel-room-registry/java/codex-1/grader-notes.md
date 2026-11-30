- 总体质量高：编译与 `dexcli visualize` 均通过；每个房间一个长期 `RoomFlow`，Flow ID 用 base64url 编码 hotel 和 room 且以 `.` 分隔，无歧义；controller 只经 RPC 和 Client 读写。
- 注册：无锁的 `RegisterRoom` 用 `<flowId>/registration` 调物业系统，同一 commit 写入 `room`（含注册号）和 `revision=1`，controller 用 `waitForAttributeMatch(revision > 0)` 等待，满足"记录保存即返回"。
- 去重：稳定 Flow ID + 全部六个字段的 SHA-256 Request ID + `DISALLOW` + `ignoreAlreadyStarted`，不同详情的 `FlowAlreadyStartedException` 转为拒绝。
- 并发与刷新：`editRoom` 锁 `revision` 并校验 expectedRevision；key-card 结果由短的加锁 Step `SaveKeyCards` 合并并递增 revision；锁冲突返回"重试"。
- 没有明显的 Dex 规则违规。
- 小问题一：`SetUpKeyCards` 的 method/heartbeat timeout 都是 5 分钟，fake 默认 3 分钟、上限 4 分钟，余量偏小；真实 provider 若超过 5 分钟且不发 heartbeat，健康调用会被判超时。
- 小问题二：Java 阻塞调用（`Thread.sleep`）没有客户端超时（rubric 只建议、不计分）。
- 设计差异：投影的是单个 JSON 对象 Attribute `room`，靠 JSONB 列 + generated columns 暴露字段，而不是逐字段 Attribute。按 server 文档，JSON 对象可写入 JSONB 列，业务效果相同，因此判通过；代价是每次修改都会重写整个快照。
- 初始 `revision=1` 在无锁 Step 中写入；RPC 在 room 为空时只拒绝、不写，因此不会丢失更新（属于 rubric 允许的替代方案）。
- rubric 未覆盖、做得好的：重复注册在编辑之后仍返回现有房间；key-card 重试耗尽后走 `RecordKeyCardFailure`，房间保持开放；README 写明了投影丢失后的补救方法。
- rubric 未覆盖的风险：`waitForRevision` 超时 20 秒后抛 `RegistrationPending`，这个处理合理，但没有区分 Flow 失败的情况。
- 对应 skill：key-card 超时余量与客户端超时属于 `dex-sdk` Step 超时与 heartbeat 指引；其余各项都已遵循 Entity Flow with Attribute Sync 与 start identity 规则。

rubric_passed/rubric_total: 10/10
