# 09cbbbad / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 Flow，Flow ID `room~<hotel>~<room>`，标识符白名单排除了分隔符 `~`，rowKey 也能无歧义拆分；compile 和 visualize 都通过。
- 注册路径正确：`RequestRegistration` 在不持锁的 Step 里用 Flow ID 作为幂等 reference 调 property system，`SaveRoom` 在 revision 锁下同一次 commit 写入记录、registration number 和 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 等待，符合 item 4 对同一 commit 的要求。
- 并发与刷新：唯一的 RPC `changeRoom` 锁 `revision`，还加了 expected-revision 检查；`RpcLockConflictException` 转成 RETRY。key-card 结果 Step 也在同一把锁下递增 revision。
- 启动身份：Request ID 是全部注册字段的 SHA-256，`DISALLOW` + `ignoreAlreadyStarted`，已启动冲突转成拒绝，没有 Dex 之外的去重。
- 最严重的 Dex 规则问题：无。
- 小风险（rubric 未扣分）：`SetUpKeyCards` 的 heartbeat 和 method timeout 都只有 4 分钟，只覆盖 fake 的最大 180 秒延迟；需求说 setup 要“几分钟”，真实 provider 稍慢就会超时重试，余量偏紧（参考答案用 15 分钟）。skills 里关于给静默长调用设足够 heartbeat timeout 的指引可以避免这一点。
- 取消与客户端超时：key-card 调用是 Java 阻塞的 `Function`，没有客户端超时（按 rubric 只建议、不计分）；fake 的 `Thread.sleep` 能响应 interrupt。
- rubric 未覆盖的优点：失败转向 `SaveKeyCardResult`，它正确处理 recovery Step 的 null 输入（SDK 文档：recovery Step 收到 null），并记录 FAILED 后房间保持开放；`revision` 也做了投影（可接受的替代方案）。
- rubric 未覆盖的缺点：`changeRoom` 每次都重写全部 Attribute（包括 key-card 字段），在同一把锁下是安全的，但写入量偏大。README 声称这样能“修复丢失的投影”，这一点没有经过验证。
- 10/10
