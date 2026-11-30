# a8bd7871 / C17-survey-fieldwork 评分说明

- 整体质量较高：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 只由 fieldwork number 推导；study 在无锁的 Execute 中用稳定 Request ID 启动 fieldwork，并用 readFieldwork 校验已存在 run 的业务身份；reconcile Timer 通过 `describeFlow` 和保留 run 的只读 RPC 读取终态，所以团队手工 StopFlow 或超时的 fieldwork 也会计为已结束；quick study 到达法定数后，由子 Flow 的 `StopPanel` 调用 panel stop，因此付费确实会停止。
- 最严重的 Dex 规则问题：出现 rejected admission（fieldwork number 被另一个 job 占用）时，study 进入 `study-cleanup`，停止其余所有 fieldwork，最后 `forceFail` 整个 study（`src/study.ts:179-195`）。这违反了 SKILL.md 中"never waits for, counts, or stops that run"的精神：拒绝准入应当只列出，不能拖垮整个 study。按 rubric 只在第 4 项扣分；第 5 项的 `min(ceil(n/2), admitted)` 缺口也源于这里，见第 5 项说明。
- 第 1 项失败：报告把 rejected admission 写成 `status: "failed"`（`src/study.ts:73-76`）。内部记录虽然有单独的 `rejected` 字段，但持久化的报告仍把它标成失败。
- 第 2 项：panel 报告失败时，fieldwork Flow 以 gracefulComplete 结束，失败只写进 `naturalOutcome` Attribute，Flow 本身不进入 failed 状态。这是业务结果记录，判为可接受的替代方案。
- 第 3 项：timeout handler 用的是 HANDLER 策略，DeadEnd 之后 Flow 已没有超时，能否真正结束依赖 Worker 和 panel stop 成功（`ReattemptStop` 会无限重试）。rubric 没有覆盖这点，README 也如实写明了这个依赖。
- rubric 未覆盖的优点：stop 按 run ID 调用 RPC，替换后的 run 不会被误停；收尾阶段新准入的 run 也会被停止；panel start 的 reference 区分首次启动和团队 retry。
- rubric 未覆盖的缺点：`CollectResults.waitFor` 用 `Date.now()` 计算 Timer；quick study 要等被停 run 的终态经 reconcile 确认之后才关闭，如果 panel stop 一直不能确认，study 就永远不会关闭。
- objective：job.json 中 visualize 为 `error`，原因是 workspace 没有 node_modules（`typescript_analyzer_failed`）。我在 scratchpad 安装依赖、设置 NODE_PATH 后重跑 `dexcli visualize --lint app`，两个文件都通过，只有 `start_input_unresolved` warning，所以记为 pass。
- 可避免失败的 skill 指引：SKILL.md "Learn a top-level child's outcome from its run status" 一段要求 rejected admission 是"its own state, never ended or failed"，并且不等待、不计数、不停止。遵守这一段就能同时避免第 1 项和第 4 项的失败：报告单列 rejected，quorum 取 `min(ceil(n/2), admitted)`，不让 study 失败。

rubric_passed/rubric_total = 7/9
