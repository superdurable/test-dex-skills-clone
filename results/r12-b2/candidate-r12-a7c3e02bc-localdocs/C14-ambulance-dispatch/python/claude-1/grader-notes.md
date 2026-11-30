# C14 ae9507b5 评分笔记

- 总体质量：高。三家地理编码用一个 Step type `GeocodeAtProvider` 的 `go_to_many` 做 first-win，胜者 `with_canceling_sibling_steps` 取消其余；有界重试加 `on_execute_failure_proceed_to(GiveUpOnProvider)` 只结束该分支；dispatch 用 `dispatch-<incident>-<station>-<crew>` 稳定 reference；compile 与 visualize 均 pass。
- 取消处理正确：async handler 的 task 取消和 `is_cancellation_requested` 轮询都会关闭进行中的请求（`flow.py:118-131`、`flow.py:207-221`），车站请求还主动调用 `withdraw_crew_request`。
- 无严重 Dex 规则违规。
- 与参考设计的差异（按等价机制判 pass）：五个车站没有用 Join 的 cancelling partial join（`forBranches(round, 2)`），而是 `RecordCrewAnswer` 在 `ANSWERS.lock()` 下累加，第二个答复时 `with_canceling_steps(AwaitCrew)` 并进入 dispatch。skill `core/patterns.md` 的 Partial join and reset 是更直接的写法，状态和图更清楚，也不需要锁。
- 位置不是在胜者 Execute 的同一 commit 写入，而是下一个 Step `AcceptLocation` 在锁下写入并做 first-wins 检查；保证等价，但多了一个 Step，`AcceptLocation` 里的 `with_canceling_steps(GeocodeAtProvider)` 是多余的。
- 质量问题（rubric 未覆盖）：每 0.25 秒发一次 `heartbeat`（`POLL_SECONDS`），8 个并发分支会产生大量心跳帧；每几秒一次就足够 30s 的 heartbeat timeout（skills 无频率上限规则，不算违规）。
- `GiveUpOnStation` 不加锁读 `ANSWERS`，但只有至少 4 站失败时才会走到判断，此时最多 1 个答复，不会误判；“前两名”由 `ANSWERS` 锁的获取顺序决定，仍是 Dex 串行化的顺序。
- rubric 未覆盖的加分点：迟到答复走 `ReleaseLateCrew` 主动释放车站；controller 用 request_id + `ignore_already_started` 使重复上报幂等。
- 若遵循 skill「Partial join and reset」的 cancelling variant，可去掉 Attribute 锁累加器和 `ReleaseLateCrew` 的复杂度。

rubric_passed/rubric_total: 10/10
