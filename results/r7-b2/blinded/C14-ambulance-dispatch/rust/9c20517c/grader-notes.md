# 9c20517c / C14-ambulance-dispatch 评分笔记

- 总体：Rust 实现完整，编译与 `dexcli visualize` 均通过。first win（`go_to_many` 三个 `LookupAddress` + `cancel_sibling_step`）、失败路由（3 次重试后 `GiveUpProvider` 只结束本分支）、取消信号（循环中 `context.is_cancelled()` 后 `geocode_close` / `crew_request_withdraw`）、稳定 dispatch reference、Client 读 Attribute 都正确。
- 最严重的 Dex 规则偏差：五个站点的"先到两个"没有用 Join `for_branches(&round, 2)`，而是 `go_to_many` 五个 `RequestCrew` 后进入 `RecordCrewOffer`，在 `CREW_OFFERS.lock()` 下自建计数器挑出前两名（flow.rs:360-379）。skill 的 Partial join 要求"应用不维护计数器"，first k of n 应使用 Join。
- 按评分规则 2，该替代方案有锁串行化、持久、在同一 decision 中 `cancel_step(&RequestCrew)` 并进入 dispatch、迟到答复被 `dead_end`，保证等价，因此第 4、5 项判通过；但多出 `RecordCrewOffer`、`WithdrawOtherRequests` 等 Step 和 4 个辅助 Attribute，图更复杂。
- 次要偏差：位置不是在赢家 Execute 的同一 commit 写入，而是多一跳 `RecordLocation`（加锁 + 首写检查），且该 Step 又冗余地 `cancel_step(&LookupAddress)`；第 3 项按等价机制判通过。
- 其他小问题（rubric 未覆盖）：`MarkStationUnavailable` 和 `GiveUpProvider` 读 `CREW_OFFERS` / `LOCATION` 时未持对应锁，极端情况下可能误判 `force_fail`；`WithdrawOtherRequests` 与取消信号的撤回重复（幂等，无害）；模块名 `runtime` 属泛名。
- rubric 遗漏：没有限制"用 Attribute 计数器替代 Join"这一 skill 反模式，也没有检查辅助 Step 的锁一致性。
- 可避免偏差的 skill 指引：`references/core/patterns.md` 的 "Partial join and reset"（cancelling variant：join Step 在同一 decision 中 `cancelSiblingSteps`）和 "Await parallel Steps"（"The application keeps no counter"）；`references/rust/primitives.md` 中 Partial join 一行 `JOIN.for_branches(&round, k)`；`references/core/attribute.md` 的锁规则（同一不变量的读者也应声明锁）。

10/10
