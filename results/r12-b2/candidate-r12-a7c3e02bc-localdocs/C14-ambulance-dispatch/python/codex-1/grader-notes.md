# C14-ambulance-dispatch / 5ef9fa00 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过（0 error / 0 warning）。业务流程完整：先三路 geocode 抢先，再五个站点里取前两个，然后带稳定 reference 派车。Attribute 覆盖了 location、provider 和 dispatched crews，controller 用 `get_attributes` 读状态。
- 两段并行都没用 `withCancelingSiblingSteps` 或 Join，而是"各分支 Step 往 Channel 发一次消息后 `dead_end`，由一个消费 Step 按提交顺序取前 N 条，并在同一个 decision 里用 `with_canceling_steps` 按 Step type 取消其余分支"。rubric 第 4 条明确认可这种等价形式；第 1、3 条按评分规则 2 视为等价通过。保证相同：一次提交、不重复发布、同一 decision 里完成取消。代价是取消要多等一次消费 Step 的调度。
- 没有严重的 Dex 规则违规。小问题：`DispatchCrew` 是同步 Execute，调用同步的 fake 时没有客户端超时。rubric 写明推荐但不计分，这里只做记录。async handler 里直接调用同步的 sqlite（`services.py`）会短暂阻塞 event loop，只影响 fake。
- `FindLocation` 和 `AskStation` 的 `execute_method_timeout` 和 `heartbeat_timeout` 都是 5 分钟，盖得住"几秒到几分钟"的调用，并且通过 `await` 让 asyncio 取消信号到达调用处。
- rubric 没覆盖到的优点：除了 Dex 取消，还按 reference 写 withdraw 墓碑（`GeocoderExhausted`、`RequestCrews`、`WithdrawOtherRequests`），这样尚未打开或在截止前已答复的请求也会被关闭。全部 provider 失败时以 `location_failed` 优雅结束。启动时 `request_id` 取 incident+address 的哈希，同号不同地址会报冲突。
- rubric 没覆盖到的风险：`DispatchCrew` 和 `AskStation` 没有 `ExecuteFailure` 路由，重试耗尽会让整个 run 失败（rubric 未要求）。`FinishIncident` 要等 3 个 ack，所以一次派车永久失败时 run 停在失败状态，不会给出部分派车的视图（不计分）。
- 若按 skill `python/patterns.md`"First win"（获胜者自己返回 `.with_canceling_sibling_steps(Loser)`）和"Partial join"（`join.for_branches(round, 2)`）实现，结构会更接近标准模式，也能省掉一次调度。当前实现不算失败。

10/10
