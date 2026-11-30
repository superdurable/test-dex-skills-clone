# C13 d1b36392 评分笔记

- 整体质量高：Rust 实现编译和 `dexcli visualize` 均通过（仅 `box-count` unused_resource 警告）。设计为每个 kind 两个 Step（`AdmitOcrBox` → `RecognizeText`，`AdmitColorBox` → `CorrectColor`），由 `BeginCollection` 用 `go_to_many` 同时启动，两个分支都以 `graceful_complete` 结束。
- 暂停用 admission Step WaitFor 里的 60 秒 durable `Timer`，并用 `any_of` 叠加每个 kind 自己的 stop Channel，stop 时能提前唤醒；box 1 跳过等待。
- stop 边界比要求更强：admission Step 与 `RequestStop` RPC 共用 `stop-requested` 的 Attribute lock，处理 Step 不加锁、永不取消，正在处理的 box 一定做完。
- 最严重的 Dex 规则问题：外部服务调用 `mock_ocr(self.0)` / `mock_color_correction(self.0)`（`src/digitization.rs:182,250`）没有传入由 Flow ID、kind、box 编号组成的幂等 reference。box 编号虽然通过已提交的 Step input 推进，但服务调用成功而 Dex 未提交时会重跑，真实服务无从去重；README 只写了“真实服务需要按 collection、service、box 去重”，代码没有落实，rubric 第 7 项因此不通过。
- 若遵循 `dex-app-builder/references/backend-implementation.md:140` 的规则（外部 effect 放在 `Execute`，并带稳定的 idempotency identity），即可避免该失败。
- 时间预算正确：box Step 的 heartbeat timeout 21 分钟、method timeout 22 分钟，均大于 20 分钟，retry total_duration 2 小时有界。但 mock 用阻塞的 `thread::sleep`，没有 client timeout（推荐项，不计分）。
- rubric 未覆盖的优点：controller 用 `IdReusePolicy::Disallow`、`request_id`、`ignore_already_started` 让重复 start 幂等，对 `RpcLockConflict` 做有界重试，对已结束的 Flow 给出 `AlreadyFinished`；`Progress` 还暴露了 `in_flight_box`。
- rubric 未覆盖的小问题：两个 kind 的 admission Step 共用同一个 `stop-requested` lock，会有短暂互相等待（每次只是短 admission，不影响“互不等待”的业务要求）；`box-count` Attribute 只在 start 时写入，Flow 内没有读取。
- 结果：10/11
