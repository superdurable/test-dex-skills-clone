# f9aca2f8 / C11-hotel-room-registry 评分笔记

- 整体质量高：每个房间一个长期 `RoomFlow`，第一个 Step 在 Execute 里用 Flow ID 作幂等 reference 调 PMS，把记录、`registration_number` 和 `revision=1` 放在同一次 commit；controller 用 `waitForAttributeMatch(revision > 0)` 早返回，key-card 是独立 Step。
- 编译和 `dexcli visualize` 都通过；visualize 只有两个 `start_input_unresolved` warning（`RoomRegistration` 在别的文件里声明）。
- 并发：`changeRoom` 锁 `revision`，并检查 `expectedRevision`；key-card 结果 Step 也在同一把锁下递增 `revision`；`RpcLockConflictException` 映射为 `BUSY_TRY_AGAIN`。
- 启动身份：Request ID 是完整注册详情的 SHA-256，配合 `ignoreAlreadyStarted(true)`；不同详情得到 `FlowAlreadyStartedException`，被转成拒绝。`ALLOW_IF_PREVIOUS_FAILED` 只会在注册失败（还没有记录）之后重开，符合 skill 的 Root Flow admission 规则。
- key-card Step 显式设置 heartbeatTimeout 21m，大于 method timeout 20m，重试预算也是显式的，符合 `step.md` 对静默长调用的要求。
- 最严重的 Dex 规则问题：没有违反 rubric 的问题。小瑕疵：Flow ID 校验只在 `registerRoom` 做，`changeRoom`/`getRoom`/`watchRoom` 没有再校验 hotel code。hotel `A-B` room `C` 的改动会落到 room `A`/`B-C` 上，但 `A-B` 本来就注册不了，所以不会出现两个真实房间共用一个 Flow 的情况。
- rubric 没覆盖的问题：`RegisterRoom` 用默认 heartbeat timeout，PMS 调用需要几秒，大概率够用但没有显式设置；`watchRoom` 没有捕获 `FlowNotActiveOrNotFoundException`；`changeRoom` RPC 里用了 `Instant.now()` 作 `last_cleaned_at`（不是外部调用，可以接受）。
- rubric 没覆盖的优点：SQL 提供了只读 analyst 角色和带类型的 view；注册失败有 `RegistrationFailed` 路径，controller 把它映射成 `FAILED_TRY_AGAIN`。
- skill 指引：如果在每个使用 Flow ID 的入口都按 `error-handling.md` 的 start identity 规则统一校验，就能避免上面的校验缺口。
- 结果：10/10
