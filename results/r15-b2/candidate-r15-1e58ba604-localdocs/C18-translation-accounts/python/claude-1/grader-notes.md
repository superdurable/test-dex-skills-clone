# e098dee7 / C18-translation-accounts 评分笔记

- 整体：结构完整，三个 Flow（`DocumentSubmission`、`VendorAccountIntake`、`TranslationJob`）加 controller；25 个 worker 池、哈希分区、关闭后由新文档重开、供应商 key 来自文档（日志 42 次调用无重复 reference）、6 小时调用的超时和心跳都做对了。
- 客观检查：compile 失败的原因是没有 `pyproject.toml`/`requirements.txt`，harness 没装 `httpx`，导入 `translation_app` 失败（SDK 名称本身都存在）；visualize 失败，原因是缺少每个 Step 的 `dex:group`/`dex:explanation`，以及构造后再互相赋值 Step 引用（`self.take.run_job = ...`、`self.offer.confirm = ...`）导致 `dynamic_class`/`unknown_step_target`。
- 最严重的 Dex 规则问题：等待数单独存成 Attribute 计数器（`account-state.waiting`），而不是读 `WAITING` 的 Channel size。skill 的 long-lived parent 写明 "The admission RPC checks the Channel size... Do not keep a separate waiting counter"；而且 `Take` 在关闭时 `dead_end`（:208-209）消费了文档却不减计数，确实会漂移。第 3、8 项因此不通过。
- rubric 没覆盖的问题：
  - `Take` 在关闭后直接丢弃已消费的文档，依靠 `Confirm` 每 10 秒轮询发现账户 run 结束，再转 `Parked` 每 20 秒轮询。文档没有丢，但 skill 要求 worker 拥有已消费的请求，并通过 `ReturnRequest` 显式交回。
  - `Offer`/`Confirm`/`Parked` 是固定 10-20 秒、无退避、无轮数上限的 Timer 自循环，长期拒收时历史会持续增长；skill 要求 Timer 轮询循环有上限。
  - `Monitor` 每个运行中的翻译都占一个 Worker 任务槽做 `wait_for_flow` 长轮询（4x25 Monitor 加 4x25 Translate，正好等于 `max_concurrent_tasks=200`）；心跳超时用 2 分钟，skill 建议保持 1 分钟。
  - `Init` 写 `account-state` 时不加锁（analyzer 报 `lock_requirement_not_declared`）。实际影响有限，因为在 Init 之前 RPC 读到未设置的值会 KeyError，之后会重试。
- 好的一面（rubric 没有加分）：RPC request ID 按尝试次数固定，结果不明时可以去重；`Confirm` 用账户 run ID 判断文档是否被交回，处理了关闭后又重开的竞争。
- 照 skill 做就能避免的失败：第 3、8 项，按 `references/core/patterns/parallel.md` 的 Back pressure 和 Long-lived parent，用 `WAITING.size(context)` 做准入和展示；visualize 失败，按 `references/python/python.md` 的 "Dex Web metadata" 给每个 Step 加 group/explanation，并在构造时注入目标 Step；compile 失败，把 `httpx` 依赖写进 `pyproject.toml`。

8/10
