# C13 c04139e7 评分说明

- 整体质量较高：`go_to_many` 静态并行两条分支，每个 Execute 只处理一个 box，durable Timer 做 1 分钟间隔，stop RPC 写 `stop-requested`，并与 Gate Step 共享 `execute_lock`（比 rubric 要求的边界更强），两条分支都 `graceful_complete`。compile 和 visualize 都通过，没有 diagnostics。
- 最严重的 Dex 规则问题：box Step（`RecognizeBox`、`CorrectBox`，`src/flow.rs:111-170`）没有设置任何 `StepOptions`。真实服务每个 box 要静默 5 到 20 分钟，默认 heartbeat timeout 是 1 分钟，健康的 box 会超时并重试；retry 总时长也没有显式设置。README 写了 "Defaults govern short handlers and retries"，说明作者只按 fake 立即返回的情况设计。
- rubric 没覆盖到的优点：Flow ID 用 `archive-<customer>`，加上收尾 cooldown，把 1 分钟间隔扩展到同一客户的多个 collection；start 带 `request_id` 和 `ignore_already_started`；`stopped_early` 按 `done < boxes` 计算；stop 遇到锁冲突时有有限次数的重试。
- rubric 没覆盖到的瑕疵：服务 reference 用 `(collection, box)`，没有 Flow ID，kind 只靠调用的服务来区分；如果不同客户用了相同的 collection 名，真实服务按这个 reference 去重时会冲突。最后一个 box 之后还会多等 1 分钟才结束（作者有意这样设计）。fake 的返回值被忽略。
- 第 7 项按等价设计判通过：box 计数和 box 的处理在同一个 Execute 里提交，重试时 reference 不变。
- 第 11 项是 2026-11-26 新增的条目，本次按 rubric 当前版本计分。
- 第 11 项的失败，按 `dex-app-builder/SKILL.md` 的 "Long-running Steps set their time budget" 规则（heartbeat timeout 不小于 method timeout，并显式设置 retry 总时长）以及 `references/core/step.md#time-bounds` 去做就能避免。

10/11
