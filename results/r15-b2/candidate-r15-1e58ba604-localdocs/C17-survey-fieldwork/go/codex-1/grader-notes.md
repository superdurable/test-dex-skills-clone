# C17-survey-fieldwork / 67df21dd 评分笔记

- 整体质量较高：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 由 fieldwork number 加 attempt 派生（`fieldworkID`），启动用绑定完整请求的 Request ID、`IDReuseDisallow`、ignore already started，并在 already-started 时比对持久化的 `attemptIdentity`；30 天 Flow timeout 加 timeout handler；study 用 Timer 对每个子 Flow 做 reconcile 读，覆盖失败、超时和团队 stop。
- panel 服务按规范调用：start 的 reference 是每个 attempt 固定的 Flow ID，状态轮询在 Execute 里、中间是 durable Timer；stop 走子 Flow 的 `RequestStop` RPC，进入 `stopPanel` 调用 panel stop，还处理了“stop 先于 start 到达”的情况（`settlePanelStart`、`confirmPanelStop`）。
- 最严重的 Dex 规则问题：rejected admission（fieldwork number 已被另一个请求占用）在 `launchFieldwork`（study.go:114-121）里被记成 `failed`（reason `fieldwork_number_conflict`），并发布到 `panelEnded`，所以它会计入 quick study 的 quorum（目标是 `ceil(n/2)`，不是 `min(ceil(n/2), admitted)`）。例子：4 个 panel 里有 2 个被拒，quorum 会马上凑满，真正启动的 2 个 fieldwork 都会被 stop，而它们一个都没有结束。item 1 和 item 5 因此失败。
- 遵循 skill `flow.md#child-jobs-with-their-own-identity` 的“not this parent's child: never wait for, count, or stop it”，并把 rejected 单独记成一种状态，就能避免这两项失败。
- rubric 没覆盖的问题：`Jobs.Client` 是导出的可变字段，在构造之后才赋值（main.go:62）。它起到 Client provider 的作用，但仍是构造后注入，不符合 constructor injection 规则，未计分。
- rubric 没覆盖的问题：fieldwork 失败时 Flow 以 `ForceComplete` 正常完成，失败只记在 `fieldwork-outcome` Attribute 里，Flow 本身不进入 failed 状态。按 business 等价处理，item 2 判通过。
- rubric 没覆盖的问题：`startPanel` 和 `pollPanel` 的重试上限只有 5 分钟，用完会进入 `recoverPanel`，直接 stop 掉 fieldwork。panel 服务短暂故障就会提前终止一个要跑数周的 fieldwork，偏激进。
- 加分点：retry 和 lookup 时用 `findAttempt` 按 attempt 依次查找，用 `request_id` 去重；controller 提供 lookup、stop、retry、直接 start 等入口（不计分）。
- dexcli visualize 对 `stop-reason` 报了 `lock_requirement_not_declared` 警告。实际上所有写入都持有 `stopReason` 锁，不是缺陷。
- services log 里同一个 fieldwork number 出现多个 reference，都来自 operator retry（attempt 递增）；没有发现同一个 attempt 被重复 apply 的情况。

7/9
