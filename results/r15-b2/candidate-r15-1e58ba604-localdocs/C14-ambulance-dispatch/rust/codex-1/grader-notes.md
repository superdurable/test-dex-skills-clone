# 66466a53 / C14-ambulance-dispatch 评分说明

- 总体质量高：调用真实的 provided services，三路 lookup 与五路 station 都用 channel 发布加一个等待 Step（`SelectLocation`、`SelectCrews`）在同一决策里 `cancel_sibling_step`，HTTP 调用在 `context.is_cancelled()` 时 drop future 并关闭连接，日志里 lookup 与 rostering 都有 `aborted_by_client`。
- 第 1 项用的是 channel 消费者决定 first win（不是赢家自己 cancel），属于与第 4 项明确允许的同类等价形态：losers 被取消，无 Attribute 标志位；代价是 losers 多开一个 WaitFor 到 Execute 的间隔，日志里第二个快 provider 也返回了 ok（被忽略），可接受。
- 失败路由完整：lookup 与 station 都有 3 次有界重试和 `on_execute_failure_proceed_to` 到 dead_end Step；dispatch 用 `sha256(flow_id, crew_id)` 作稳定 reference，15 分钟 total duration 后记 `Unconfirmed`；日志证实 `timeout_after_apply` 后同 reference 的重试被判 `duplicate`。
- 最严重的 Dex 规则问题（第 10 项）：`bounded_io`（`src/incident.rs:137`）只设了 `execute_method_timeout`，没有 `heartbeat_timeout`，也没有后台 heartbeat；lookup 调用最长 3 分钟、rostering 最长 5 分钟都是静默的，默认 1 分钟 heartbeat timeout 会让健康的慢调用超时并重试（并重复计费 / 重复请求 station）。测试里调用都在 1 秒内，所以没暴露。
- 有每次调用的 reqwest client timeout（`services.rs:221`），station 列表来自 `GET /stations/nearest`，不是硬编码。
- rubric 没覆盖的好点：校验 provider 返回的 provider 名与坐标范围、校验五个 station 去重、两条 crew 同 ID 时 force_fail；dispatch 结果按 slot 存入 AttributeMap，能区分已确认与未确认。
- rubric 没覆盖的小问题：controller 的 `Status` 在非 Running 时调用 `wait_for_flow_with_timeout` 只为拿 error message，略多余；flow ID 只由 incident number 派生（与参考一致）。
- 若遵循 skill `dex-app-builder/SKILL.md` 中 "The heartbeat timeout is 1 minute by default ... A call that can stay silent longer needs a higher heartbeat timeout or heartbeats from a background task"，以及 `references/core/step.md` 第 163 行同一规则，就能避免第 10 项失败（把 heartbeat_timeout 设到 4 分钟 / 6 分钟以上，或在 `cancellable` 轮询循环里 `record_heartbeat`）。

rubric_passed/rubric_total: 9/10
