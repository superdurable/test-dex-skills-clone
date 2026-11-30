# C17-survey-fieldwork / 99acbcb1 评分笔记

- 整体质量：较高。`FieldworkFlow` 是独立 top-level Flow，Flow ID 只由 fieldwork number 派生；study 在 Execute 里分批启动，用稳定 `request_id` + `ignore_already_started` + `DISALLOW`，按持久化的 `JOB` 判断身份，冲突写入 `StudyState.rejected`。结果有 report RPC 发到 Channel，也有 reconcile Timer 通过 Client 读子 Flow，按 fieldwork number 去重。compile 和 visualize 都通过。
- 30 天：每次启动都设 30 天 Flow timeout（`HANDLER`）。`handle_timeout` 发出停止请求后 `dead_end`，由唯一的工作路径走 `StopPanel` 调 panel stop 再结束，没有 GracefulComplete 等待正在运行的 Step 的问题。
- quick study 到达 quorum 后，对未结束的 admitted fieldwork 调子 Flow 的 `request_stop` RPC，由子 Flow 的 `StopPanel` 调 `POST .../stop`，停止付费，正确。
- 最严重的问题（item 4）：只要有一个 admission 被拒（fieldwork number 已被别的 job 占用），study 就停掉所有已 admitted 的 fieldwork，并在 `CloseStudy` 里 `force_fail` 整个 study（study.py:173-175, 305-307）。一个面板冲突就让整个 study 作废，还会停掉正常进行、正在付费的 fieldwork。按 rubric 只在 item 4 扣分；item 5 的 `min(ceil(n/2), admitted)` 分支因此走不到，记在这里。
- rubric 没覆盖的问题：`WatchPanel` 和 `StartPanel` 的 Execute 失败 3 次（约 45 秒）就转到 `RecoverPanel`，停掉 panel fieldwork 并记为 failed（fieldwork.py:109-112, 164-168）。panel service 短暂不可用，就会永久结束一个要跑几周的 fieldwork，太激进。
- rubric 没覆盖的问题：panel 报告失败时，子 Flow 以 `graceful_complete` 结束，失败放在输出里，而不是让 Flow fail。业务上可以接受，但 Dex 状态看不出失败。
- 好的地方：controller 的 retry 用 `ALLOW_IF_NOT_RUNNING`，每次重试生成新的 reference；对 active run 直接拒绝；子 Flow 的 stop RPC 校验 run ID。
- 可避免的指引：skill `flow.md#child-jobs-with-their-own-identity` 要求把被拒的 admission 作为单独状态列在报告里，不等它、不计入 quorum，而不是让整个 study 失败。按这条做就能避免 item 4 的失败。
- 8/9
