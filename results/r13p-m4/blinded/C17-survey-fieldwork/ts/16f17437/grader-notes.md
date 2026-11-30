# C17-survey-fieldwork / 16f17437 评分笔记

- 总体：设计干净且基本正确。`FieldworkFlow` 是顶层 Flow，Flow ID 等于 fieldwork number。study 在 Execute 里用稳定 Request ID 启动它，按 `owner-study` 校验身份，并把 rejected admission 单独记录。之后用 reconcile Timer 读子 Flow 的终态，quorum 为 `min(ceil(n/2), live)`。停止时走 stop RPC，再由子 Flow 调用 panel stop。30 天 Flow timeout 走 HANDLER，handler 里先停 panel 再 forceComplete。全程没有用锁，WaitFor 也干净。services 日志里没有重复 apply，也没有一个业务 key 用多个 reference。
- 最严重的问题（第 4 项）：`MonitorFieldwork` 只读最新 run，读到的 run 的 `owner-study` 与本 study 不符时，直接 return，什么都不记录（`study-flow.ts:106-109`）。触发场景：认领的 run 已结束，团队在下一次 reconcile 之前就重试。本仓库 controller 的 retry 用 owner `""` 新开 run（`main.ts:85-89,99-101`）。这样原 run 的结束永远不会被记录，full study 永远不关闭；quick study 在这个 panel 是凑满 quorum 所必需时也会卡住。`describeFlow` 和 `getAttributes` 是两次读，中间如果插入一个替换 run，结果相同。
- 对照 skill：`SKILL.md:360` 和 `flow.md:116` 要求只在认领时校验身份。对认领后的 run，应当读出它的终态并记录，或者按认领的 run ID 去 reconcile（`flow.md:102-103`）。不应在之后每次读最新 run 时再按身份默默跳过。按这些规则做就不会卡住。
- 子 Flow 遇到 panel 失败时不 fail，而是 gracefulComplete 并写入 outcome `failed`。这个 outcome 是持久的，study 也能正确映射，所以按评分规则 2 判为通过。
- rubric 没覆盖的问题一：`FW-${studyNumber}-${panelId}` 不是单射。例如 study `A-B` + panel `C` 和 study `A` + panel `B-C` 会冲突，后来的那个 study 会把该 panel 记为 rejected，这个 panel 就永远不会做 fieldwork。
- rubric 没覆盖的问题二：controller 启动 study 时 requestId 固定为 `start-study:<n>`，并开了 `ignoreAlreadyStarted`。同一 study number 带着不同的 panel 列表再次提交时，会静默返回 202。
- 额外的优点：`AwaitStopped` 会等被停的 fieldwork 真正结束，并补发 stop。这比要求的更稳妥。
- 客观项：compile 为 pass。`job.json` 里 visualize 是 `error`，且 `visualizeFiles` 为空，说明 harness 没有分析任何文件。我按 schema 记为 fail，没有重跑，这不影响 rubric 分数。

8/9
