# C6-print-order / 8435d2fc 评分说明

- 总体：结构与参考答案一致（Join `fork` + `go_to_many` → `RenderPhoto` 用 `end_branch` 报告 → `AwaitRendered` 用 `for_all_branches` 等待并 `graceful_complete`），1 小时重试、15 分钟 method/heartbeat timeout、Flow ID `print-order-<order_id>`、bounded branch input 都正确；compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：`printshop/app.py` 用 `AsyncWorker`，但 `RenderPhoto.execute` 是同步 `def` 并同步调用 `render_photo`。SDK 1.45.17 的 AsyncWorker 在事件循环上直接调用同步 execute（`_async_worker_dispatcher.py` `_invoke_execute_result`），换成真实的"几分钟一张"的渲染调用后，同一 Worker 上所有照片会串行执行并卡住其他 handler，与"所有照片同时渲染"冲突。fake 是瞬时返回，所以交付代码本身能跑。
- 业务偏差：`on_execute_failure_proceed_to(RenderFailed)` 让重试 1 小时仍失败的照片记成 `failed`，订单仍被标为 `ready` 并完成，与"An order is ready only when every one of its photos is rendered"字面相悖。prompt 没说重试耗尽之后怎么办，README 也写明了这个假设，因此第 2 项不判失败。
- 小问题：`controller.py` 的 `status` 命令也会启动一个 Worker（读 Attribute 不需要 Worker）；`RenderFailed` 的 explanation 写成 "every photo failed"，措辞有误；`AwaitRendered` 按 photo_id 去重是多余的（`validate` 已保证 ID 唯一）。
- rubric 漏掉的点（坏）：没检查 async/sync 是否匹配，也没检查同步阻塞调用放在 AsyncWorker 上的问题；也没检查重试耗尽后的行为是否符合"ready only when every photo is rendered"。
- rubric 漏掉的点（好）：start 时用了稳定的 request_id 和 ignore_already_started，start 前和 start Step 里都做了校验（1–200 张、ID 唯一），check.py 断言了重试隔离（每张非 flaky 照片只渲染 1 次）。
- 能避免上述问题的 skill 指引：`dex-app-builder/references/python/python.md` 的 "Choose async or sync"（"A blocking call ... stalls every handler on the Worker. Use async I/O or `asyncio.to_thread`"，并且一个进程只选一套 surface）；重试耗尽后的处理可以按 `references/core/step.md` 的 time bounds 和 error handling 指引，先跟业务确认再决定。

rubric_passed/rubric_total: 11/11
