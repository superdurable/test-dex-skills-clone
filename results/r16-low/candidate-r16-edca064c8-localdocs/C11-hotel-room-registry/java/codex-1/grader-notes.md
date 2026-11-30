# C11 run 5bba6106 评分笔记

- 总体质量高：Java 编译和 `dexcli visualize` 都通过；每个房间一个长期 Flow，PMS 调用不加锁，随后一个短的加锁 Step 保存记录；key-card 调用不持锁，再由一个加锁 Step 合并结果并递增 `room_revision`；注册用 `waitForAttributeMatch(room_revision > 0)` 提前返回；屏幕刷新用 revision 水位线。services 日志显示两个服务各 applied 一次，reference 稳定（`pms-room-...`、`keys-room-...`）。
- 最严重的 Dex 规则问题（第 5 项失败）：`SetUpKeyCards` 的 `onExecuteFailureProceedTo(RetryKeyCards)` 等 1 分钟 Timer 后回到 `SetUpKeyCards`，每轮都拿到新的 retry 预算，又没有轮次计数、Flow timeout 或截止 Timer，形成无界循环。`IssueRegistrationNumber` 到 `RetryRegistration` 也是同样的无界循环（第 4 项没有给它打分）。
- 第 6 项用了不同机制：Request ID = Flow ID，不是由完整注册内容推导；拒绝是靠比较 `original_registration` 初始 Attribute（与 StartFlow 原子提交）来完成。它没有第二个 run，也没有 Dex 之外的查表，保证相同，所以判通过。不过这偏离了 skill 的建议：一次逻辑 start 的 Request ID 要从完整请求推导出来。
- 第 2 项把整个房间放进一个 JSON Attribute（`room_state`），在 PostgreSQL 里用 generated columns 展开成列。这与逐个 Attribute 投影的效果等价，判通过；但列结构依赖 JSON 字段名（SNAKE_CASE mapper），比较脆弱。
- rubric 没覆盖的好处：expected_revision 检查会拒绝来自旧屏幕的编辑；Java 的阻塞 HTTP 调用用 `sendAsync` + 带超时的 `get` + `cancel`，给 key-card 调用设了 495s 的 client timeout，PMS 设了 12s。
- rubric 没覆盖的问题：`republishRoom` RPC 重写同一个值来触发重新投影，属于额外的运维接口；注册等待 25 秒后返回 503，让调用方用相同内容重试，可以接受。
- 能避免失败的 skill 指引：在 failure route 重新进入 key-card Step 时，按 Step 重试和 failure route 的规则设一个持久上限（Attribute 或 Step input 里的轮次计数、Flow timeout，或截止 Timer），或者干脆像参考答案那样，重试耗尽后记录错误、让房间保持打开。

rubric_passed/rubric_total: 9/10
