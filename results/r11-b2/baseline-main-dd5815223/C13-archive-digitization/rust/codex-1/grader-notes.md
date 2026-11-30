# C13 评分笔记（run 8f3b4269，Rust）

- 整体质量高：`LaunchDigitization` 用 `go_to_many` 同时启动两个分支，每种工作按 `AdmitXxxBox -> 服务 Step -> AdmitXxxBox(next)` 每次执行处理一个 box；1 分钟间隔是 WaitFor 里的 durable Timer；stop RPC 是 transactional 的，持有两个分支的 lock，写 `stop-requested` 并给每个分支发 Channel 消息；两个分支都用 `GracefulComplete` 结束。自带的验证日志证明 stop、restart 后从 checkpoint 继续、正常完成都跑通了。
- 准入边界比 rubric 要求更强：admission Step 和 stop RPC 共用同一个分支 lock，所以 stop 要么在下一个 box 开始前提交，要么那个 box 已经被准入、会完整跑完。
- 最严重的 Dex 规则问题（item 7）：`fake_services::recognize_text/correct_color` 只接收 `context`，没有用 Flow ID + kind + box number 组成的幂等 reference。README 以 stand-in 没有副作用为由说明不需要，但真实服务是外部效果；服务调用已成功、Dex 却没提交的 box 重跑时，服务没有 key 可以去重。
- objective：编译 pass；visualize 记录为 fail，但失败全部来自 `.work/cargo/registry` 里 vendored 的 dex-sdk 测试文件，解答自己的 `src/digitization.rs` visualize pass（0 error）。
- rubric 没覆盖到的优点：开始时用固定 `request_id` 加上 `ignore_already_started` 做到幂等；`StepDurability::Sync` 让每个 box 的进度和下一步一起提交；controller 遇到 `RpcLockConflict` 会退避重试；box_count 范围校验失败时 `force_fail`。
- rubric 没覆盖到的小问题：Flow type 名 `Digitization` 偏泛（不计分）；`BOX_COUNT` 在 start 的 initial attribute 和第一个 Step 里各写了一次，有冗余。
- 服务调用是阻塞的 Rust 调用。fake 每秒轮询一次 `context.is_cancelled()`，但没有给真实客户端设 client timeout（按 rubric 只是建议，不计分）。
- 怎么避免 item 7 失败：遵守 dex-app-builder `references/core/self-check.md` 的“Every external effect has an idempotency key that is stable across attempts”，以及 `SKILL.md` 里幂等 key 必须来自 Flow ID 等 durable identity 的规则，把 `archive-<collection>/ocr/<box>` 这样的 reference 传给 fake 服务。

rubric_passed/rubric_total = 10/11
