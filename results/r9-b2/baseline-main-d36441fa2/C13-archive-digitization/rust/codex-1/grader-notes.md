# C13 77150cf3 评分笔记

- 整体质量较高：两类工作各自有 Admit/Box/Cooldown 三个 Step，PrepareCollection 用 `go_to_many` 同时启动；暂停是 Cooldown 的 WaitFor 里的 durable Timer，并可被 stop Channel 提前唤醒；`RequestStop` 与 Admit Step 共用 stop Attribute 锁，停止边界比 rubric 要求更强；`FinishDigitization` 用 `SERVICE_FINISHED.for_n(2)` 汇合后 `graceful_complete`。编译和 `dexcli visualize` 均通过。
- 最严重的 Dex 规则问题：外部调用没有幂等 reference。`recognize_text()` / `correct_color()`（src/digitization.rs:292-298）不接收任何由 Flow ID、kind、box number 组成的 key。box 序号虽由提交的 Attribute 推进，但调用成功而 Dex 未提交时重跑同一箱，真实服务无法去重（item 7 失败）。
- 模拟方式特殊：admission 把 `result_ready_ms` 写入 Step input，Box Step 用 `thread::sleep` 轮询等到时间点，同时检查 `context.is_cancelled()`。这只是模拟服务耗时，不是暂停，不扣分；但掩盖了"真实调用要传 reference"这一点。
- 时间预算：method timeout 与 heartbeat timeout 都设为 25 分钟，retry 总时长 24 小时有界，item 11 通过。真实调用的 client timeout 不存在（模拟函数无 I/O），按 rubric 只记录不扣分。
- rubric 未覆盖的好处：stop 同时唤醒冷却等待、controller 对 `RpcLockConflict` 重试并区分已完成的 Flow、start 用 request_id 去重、README 说明了按 collection 限流的边界。
- rubric 未覆盖的小问题：`ServiceProgress` 在 `finish_box` 里整体重建，依赖默认值清除 `in_flight_box`；status 只读 OCR 侧 stop 标志，两个标志总是同时写入所以无实际影响。
- 若遵循 skills `references/core/step.md:222`（"Key each external effect by an ID that is stable across attempts ... Send it to the target service"）和 `references/core/self-check.md:31`，即可避免 item 7 失败。

rubric_passed/rubric_total: 10/11
