# 9fabcef1 / C14-ambulance-dispatch 评分说明

- 整体质量：较高。编译和 `dexcli visualize` 都通过。取消式 partial join（`CREW_OFFERS.for_branches(round, 2)` 加 `cancel_sibling_step(&RequestStationCrew)`，不 reset）和参考答案一致。dispatch 引用稳定（`flow_id/crew_id`），失败路由完整，Attribute 齐全，controller 能读到状态。
- first win 用了不同的机制：胜出的 `GeocodeAddress` 不自己取消兄弟 Step，而是 publish 到 `GEOCODE_REPLIES` Channel；`ChooseLocation`（`for_one`，带计数循环）再写 `LOCATION_USED` 并 `cancel_step(&GeocodeAddress)`。这样 durability 和唯一写入方都有保证，也没有 race，所以第 1、3 项判通过。代价是多一跳 Step 调度，Channel 加计数循环也比 skill 推荐的写法复杂（`core/patterns.md` First-win：胜者返回 `.cancel_sibling_step(&Same)`）。
- 最严重的 Dex 规则问题（第 10 项失败）：新加的 `close_lookup` 和 `withdraw_request`（`src/services.rs:206`、`:244`）是调用 provider 和 station 的阻塞 Rust 调用，既不接收 `context`，也没有 client timeout 参数；它们所在的 Step（`CloseOtherLookups`、`WithdrawOtherRequests`）用的是默认 options。真实调用一旦卡住，Worker 线程就会一直被占着。`dispatch_crew`（`:254`）也一样，不过 rubric 没有把 dispatch 列进检查范围。
- 避免方法：照 `rust/primitives.md:609` 和 `SKILL.md`「Silent calls need a higher heartbeat timeout」做，给每个不能感知取消的阻塞调用配自己的 timeout；或者干脆不写显式的 close/withdraw，只靠 Step 取消，参考答案就是这样。
- rubric 没覆盖的地方，好的一面：`geocode` 和 `request_crew` 都轮询 `context.is_cancelled()`，execute/heartbeat timeout 设成 300s/310s，能盖住「几分钟」的调用；dispatch 有 `RecordUnconfirmedDispatch` 失败路由，还记录了未确认的状态；Flow ID 用 incident number 的 digest，address 放进 `request_id`。
- rubric 没覆盖的地方，不好的一面：三个 provider 全部失败时，`ChooseLocation` 会 `force_fail`，这在 rubric 里不计分。另外 `GeocodeAddress` 的 `maximum_attempts(2)` 偏少。
- 第 9 项按参考答案理解：Flow ID 只由 incident number 派生，判通过。

9/10
