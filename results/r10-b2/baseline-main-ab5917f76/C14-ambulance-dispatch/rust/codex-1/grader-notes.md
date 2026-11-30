# C14 a87cc74b 评分笔记

- 总体质量高：编译与 `dexcli visualize` 都通过；三路 geocoding 用 `go_to_many` 起三个 `LookupAddress`，有界 retry 加 `on_execute_failure_proceed_to(ReportLookupFailure)`；五站并发、取前两个、取消其余并显式 withdraw；派遣按 crew 一个 Step，reference 由 `flow_id`+站点+crew 哈希，跨 retry 稳定。worker 日志显示 Compass 在 Beacon 胜出约 55ms 后被取消，重复派遣被去重。
- 机制差异（不扣分）：没有用 winner 直接 `cancel_sibling_step`，也没有用 `Join` 的 fork/`endBranch`/`for_branches`，而是各分支 publish 到内部 Channel（`geocoder-successes`、`station-replies`），由单一消费 Step `for_one`/`for_n(2)` 后 `cancel_step` 按类型取消。单轮、单消费者下与 cancelling partial join 保证相同（持久、按提交顺序、无丢失无重复），只是 first-win 多一跳 Step 延迟。
- 最主要的 Dex 规则问题（轻微）：`ChooseLocation::execute`（incident.rs:231-242）靠 `condition_results(...).len() == 3` 和成功结果是否为空推断哪个 Condition 获胜，违背 skill `core/patterns.md` "Execute asks which Condition won; it never infers the winner from an empty result"。
- 另：若用 `Join`，skill 的 "Fork and join"/"Partial join and reset" 会给出 round token 和 sibling cancel 的标准写法，visualize 图也更贴近参考形状；本方案的 Flow 级 `cancel_step` 在单轮下没问题，但循环复用时会误伤。
- rubric 未覆盖的优点：显式 `WithdrawRequests` 用原 reference 写 tombstone，防止迟到或 retry 的请求重新占用 crew；全部 provider 失败时 `force_fail`；controller 用 `request_id` + `ignore_already_started` 保证重复报案幂等。
- rubric 未覆盖的缺点：`DispatchCrew` 8 次失败后默认让整个 run 失败（prompt 未规定）；`LookupAddress` 超时 240s 略短于参考的 5 分钟，"几分钟" 的慢 provider 可能被过早重试。
- 客户端超时：外部调用都是 fake，真实 Rust 阻塞调用的 client timeout 缺失（推荐项，不计分）；skill `rust/primitives.md` "give each call a short timeout and check `context.is_cancelled()`" 已有提示。
- 10/10
