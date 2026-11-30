# C6-print-order / 70aae9fe 评分笔记

- 总体质量高：设计与参考答案同构（Join `fork` + `go_to_many` -> 每张照片一个 `RenderPhoto` 分支 -> `end_branch` -> `AwaitRenderedPhotos` 用 `for_all_branches` 等待并 `graceful_complete`），compile 和 `dexcli visualize` 均通过。
- `RenderPhoto` 的重试策略（1h total_duration、10 分钟 execute/heartbeat timeout）与参考一致；分支输入只含本照片和 `JoinRound`，确定性无问题。
- 最严重的 Dex 规则问题：无。没有发现违反 skill 规则的写法。
- rubric 没覆盖的加分点：用 `on_execute_failure_proceed_to(RecordPhotoRenderFailure)` 在重试耗尽后仍 `end_branch`，避免 Join 永远等不到，然后整单以 `render-failed` force_fail；"每张都渲染才算 ready"的业务规则仍然成立。
- 加分点：`order-status`/`packing-summary` Attribute 只在 fork 前和 await Step 中写，不在并发分支里写，没有 read-modify-write 竞争；start 用 `request_id` + `ignore_already_started` 保证重复提交幂等；render 调用带跨重试稳定的幂等 key（Flow ID + position）。
- 小问题（不扣分）：`maximum_attempts(30)` 与 1h 总时长并存，实际由 total_duration 约束，属多余配置；controller 的 status 只读 Attribute，若 Flow 因意外失败（非 force_fail 路径）Attribute 可能仍是 `rendering`，再加一次 describe 会更稳。
- 小问题：Worker 和 Client 在 `runtime.rs` 里额外引入 tokio 只为等待注册，偏重，但不影响正确性。
- 无失败项，因此不需要指向补救的 skill 指引。

rubric_passed/rubric_total: 11/11
