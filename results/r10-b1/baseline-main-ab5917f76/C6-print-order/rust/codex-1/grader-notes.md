# C6-print-order / cbb64aac 评分说明

- 总体质量高：`DispatchPhotos` 用 `PHOTO_RESULTS.fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等待全部分支，汇总写入 `ORDER_STATE` 并作为 run output 完成；compile 与 `dexcli visualize` 均通过。
- 分支用 `end_branch` 在结束的 Execute 里上报一次，失败路由 `RecordRenderFailure` 也通过同一个 Join 上报，慢或失败的照片不会卡住其他照片的结果收集。
- 最严重的 Dex 规则问题（第 10 项失败）：`src/flow.rs:200-214` 在 Execute 里用 Worker 时钟 `first_attempt_at().elapsed() >= RETRY_WINDOW` 决定分支结果，等于手写了一份与 `execute_retry.total_duration` 重复的 deadline。retry policy 已经按 total duration 决定是否安排重试，被它安排但因 backoff 或排队晚开始的 attempt 会被这个 guard 直接判失败；Worker 与 server 时钟偏差时还可能提前触发。相对 retry policy，它会提前 deadline。
- 对应 skill 规则：`core/patterns.md` Polling 一节的 "Never: Hand-write a deadline that duplicates the method timeout or the retry total duration" 以及 "The Step code never computes a deadline"；`rust/primitives.md` 说 `first_attempt_at()` 只用于日志和幂等 key。照做的话删掉这个 guard、只依赖 `total_duration` 即可。
- rubric 没覆盖的好处：controller 用订单内容的 SHA-256 做 `request_id` 并设 `ignore_already_started`，重复提交返回同一 run；用 `initial_attribute` 在启动时就写入 Rendering，状态读取没有空窗；按行号排序让汇总顺序稳定，并支持同一照片重复下单。
- rubric 没覆盖的小问题：`heartbeat_timeout` 设为 10 分钟而渲染不发 heartbeat，符合 skill 的"silent call 时 heartbeat_timeout 至少等于 execute_method_timeout"；没有设 `maximum_attempts`，只靠 total duration 约束，可接受。任一照片最终失败时整单 `force_fail`，与"全部渲染完才 ready"的需求一致。
- 第 10 项属于结果上接近等价但不完全等价的时钟用法：正常情况下只影响窗口边界最后一次重试，但它确实让时钟决定了结果。

rubric_passed/rubric_total: 10/11
