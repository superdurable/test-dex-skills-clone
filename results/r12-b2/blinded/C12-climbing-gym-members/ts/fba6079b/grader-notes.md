# fba6079b / C12-climbing-gym-members 评分说明

- 总体质量高：一个 gym 一个 `GymFlow`（Flow ID `gym-<gymId>`，无 Flow timeout），成员用"每个成员一个 AttributeMap instance"（canonical card 作 key），controller 按确切名字 lock+load，查询只读该 instance；`canonicalCard` 在 controller 和 RPC 两侧共用；同一成员并发更新以 lock conflict 返回 `retry`，且 `updateMember` 是字段级 patch，重试后不丢改动。
- 签到日志换了机制：RPC 只 publish 到 Channel，单个 `AppendCheckIns` Step 作为唯一写者追加到 `current` 并在满 100 条时在同一次 execute 内归档；分页用 Client `getAttributes` 读选定 instance，游标是绝对 sequence，旧页稳定。两处都与 rubric 要求的保证等价，按评分规则判通过。
- 最严重的 Dex 规则问题（rubric 未覆盖）：关闭路径有竞态。`Wait.anyOf(checkIns.atLeast(1), closeRequests.forOne())` 由 close 胜出时 close 消息已被消费；若 waitFor 完成后、execute 前又到一条签到，`forceCompleteIfChannelsEmpty` 回退到 `AppendCheckIns`，close 请求丢失，gym 不会关闭，controller 的 `waitForFlow` 30 秒后超时（gym-flow.ts:68-74）。改用 `Client.stopFlow` graceful complete 或 `GracefulCompletion.requested()`（请求持续有效）可避免。
- 其他小问题：`getStepOptions` 多余的 `as StepOptions` 强转、`withMemberLock` 用 `any[]`；分页每次都额外读 `current`，页面跨两个 chunk（rubric 允许）；README 称 `dexcli visualize` 未验证，但 harness 结果为 pass。
- rubric 漏掉的好处：签到 RPC 不加锁，多前台签到互不阻塞；close 先排空待处理签到；demo（main.ts）覆盖大小写/空格、并发同成员更新、分页重读一致。
- rubric 漏掉的风险：签到为异步可见（RPC 返回后稍晚才进日志），Channel 积压上限下 RPC 会失败；单 Step 循环使每批签到都成为一次 Step 执行，历史增长较快。
- 若遵循 skill 中"长等待 Step 用 graceful completion 条件结束、先处理已消费消息"的指导，可避免上述 close 竞态。

9/9
