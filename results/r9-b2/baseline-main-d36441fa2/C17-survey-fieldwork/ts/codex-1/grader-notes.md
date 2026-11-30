# C17 survey fieldwork / 575ada2c 评分说明

- 整体质量较高：`FieldworkFlow` 是独立的 top-level Flow，Flow ID 用 fieldwork number（`fw.<study>.<panel>`）；start 在 unlocked Step 里走 Client，带稳定 Request ID、`ignoreAlreadyStarted` 和 30 天 Flow timeout；结果记在 `outcomes` AttributeMap 里，靠 Channel 唤醒，再加 60 秒 reconcile Timer 兜底。quick study 用按 run ID 定位的 `stopFieldwork` RPC 停掉剩下的 fieldwork。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 1）：没有 rejected admission 路径。另一个 request 已经占用这个 fieldwork number，或者它在 `DISALLOW` 下已有关闭的旧 run 时，`FlowAlreadyStartedError` 会在 `study.ts:55` 被直接 rethrow，`StartPanelFieldwork` 一直重试，study 卡死。代码不比对已存储的业务身份，也不把这种情况记成 rejected。`fw.` 前缀加上 controller 禁止带点号的独立编号，只在本 controller 内防住了冲突，挡不住 fieldwork 团队在自己系统里的重试或启动。
- 按 SKILL.md 的 "Child jobs with their own identity are top-level Flows" 做就能避免：遇到 already-started 时，只在已存储的业务身份匹配时 claim 这个 run，否则记一个 rejected admission，不等它、不计数、也不 stop 它。
- run 隔离（指导项，不计分）：study 记了 claimed run ID，stop RPC 和 report 都带 run ID，这点做得好。问题是 reconcile 读到 `runId` 变了时会直接 throw（`study.ts:95`），团队在 study 运行期间重试，study 就会卡住；更好的做法是把 claimed run 的终态当作结果。
- rubric 没覆盖到的优点：stop 和结果提交共用 `fieldworkOutcome` 锁，所以 stop 和 completed 不会互相覆盖；`confirmFieldworkEnd` 在读之后再核对 runId；controller 的 retry 用 `ALLOW_IF_NOT_RUNNING`，并且要求 study 已经关闭。
- rubric 没覆盖到的缺点：fieldwork 的模拟时长用 `waitFor` Timer 表示（`deadline-` 面板等 31 天），这只是测试替身，可以接受；每 60 秒对最多 500 个 pending run 逐个 `describeFlow`，开销偏大。
- 8/9
