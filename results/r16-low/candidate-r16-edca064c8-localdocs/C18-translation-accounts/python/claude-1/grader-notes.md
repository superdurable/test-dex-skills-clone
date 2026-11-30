# b02e3ffe / C18-translation-accounts 评分笔记

- 整体质量高：三个 Flow（TranslationJobFlow、SubmissionFlow、VendorAccountFlow）几乎照搬 skills `parallel.md` 的 Long-lived parent 骨架，25 个 worker 共用 `waiting-documents` Channel，`graceful_completion_requested()` 让空闲 worker 在 close 后 DeadEnd，排队文档通过新的 SubmissionFlow run 交还，`hold_run_id` 保证旧 run 结束后再投递。
- 翻译 job 是顶层 Flow（ID `TR-<submission>`），vendor `idempotency_key` 来自 submission number，重开的 account run 不会复用旧结果；services-summary 无重复 apply、无多 reference。
- Translate Step：7h method timeout、3 天 retry 上限、后台 heartbeat、异步 httpx 可被取消，item 10 完整满足。
- 最严重的问题（未计分）：`OpenIntake.execute`（flows.py:193）在没有 STATE lock 的情况下写 `account-state`，与加锁的 `admit_document` 竞争时可能覆盖 waiting 计数（dexcli 也报 `lock_requirement_not_declared`）。属于 rubric 第 3 项注明不计分的 opening race，但会让计数少记、上限可被少量突破。
- 偏离 skills：skills 明确说 admission RPC 应检查 Channel size，"Do not keep a separate waiting counter"；本解保留了单独计数器（rubric 接受精确计数器）。按 skills 用 Channel size 即可消除上面的漂移风险。
- 未计分但值得注意：SubmissionFlow 被拒时用 `go_to` 自身 + Timer 无限循环（flows.py:138-160），长期 full 时 history 无上限增长；WatchJob 用 15s Timer 轮询 describe_flow 等待子 job，而非事件驱动。
- `Deps` 在构造后再赋值（app.py:45-53）属于 post-construction wiring，违反仓库的构造注入规则（不属于 skills 规则，不计分）。
- account 打开时不带首个文档，而是靠 submission 下一轮重新 offer；文档由 submission 持有，不会丢，等价通过 item 7。
- admission RPC 没有按业务 request ID 去重（skills 建议），重复 offer 可能导致同一文档入队两次，但 StartJob 的稳定 request_id + vendor key 保证只翻译一次。
- rubric 漏掉的：未检查 Step 无锁写共享 Attribute（本解的 OpenIntake）和重试循环的 history 增长。

10/10
