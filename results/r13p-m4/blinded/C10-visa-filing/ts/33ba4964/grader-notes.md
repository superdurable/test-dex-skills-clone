# 33ba4964 / C10-visa-filing 评分笔记

- 整体：结构清晰，选了 WaitFor Timer 轮询形态，提交、退件、14 天 Flow timeout handler、取件 RPC + Channel 都正确，调用的都是提供的服务（services-summary 无重复 apply、无多 reference）。
- 最严重的 Dex 规则问题（item 4）：3 天期限用 `PollInput.elapsedSec` 累加 Timer 时长实现（`src/visa-flow.ts:115-147`），这是轮次计数，不是从提交起的 durable 3 天 Timer；Execute 耗时、portal 故障时的 retry backoff、Timer 延迟都不计入，`check overdue` 可能明显晚于 3 天才记录。
- item 6 失败：Attribute `check-status` 每次变化都提交了，但 controller 的 `watchState` 每 500ms 重读 `getAttributes`（`src/app.ts:89-98`），没有用 `waitForAttributeMatch` 或 `readStream` + resume token。
- objective：harness 的 visualize 结果是 error，原因是 workspace 没有可用的 typescript 编译器包（`package.json` 写的是 `typescript ^7.0.2`，且 node_modules 不在）；我在 /tmp 装 typescript 5.9.3 用 `--typescript-compiler` 重跑，`valid: true`，只有一个 `start_input_unresolved` warning（`ApplicationData` 定义在 services.ts），所以记 pass。
- rubric 没覆盖的问题：`CheckSecurity` 用默认 retry policy（默认 total duration），portal 长时间故障时 Flow 会直接失败而不是记录 `check overdue`；`SubmissionFailed`/`CheckOverdue`/timeout handler 的通知服务没有 key，重试会重复发通知（与 Python reference 相同，已接受）。
- rubric 没覆盖的优点：status call 同时传了 `context.cancellationSignal` 和 20s client timeout；`choosePickupSlot` 先检查 `awaiting pickup slot` 状态；Flow ID 与 portal reference 都由 application number 派生。
- 小问题：RPC 没有锁，与 `CheckSecurity` 之间无竞争问题（该 RPC 只在 approved 后可用），可接受。
- 避免 item 4 失败的 skill 指引：`dex-app-builder/SKILL.md:404` 与 `references/core/self-check.md:37`（触发工作的期限用 durable Timer / deadline watchdog，`references/core/patterns/polling-and-timers.md#deadline-watchdog`）。
- 避免 item 6 失败的 skill 指引：`references/core/client.md:22,47`（等待用 Attribute match，不要定时重读）。

rubric_passed/rubric_total = 9/11
