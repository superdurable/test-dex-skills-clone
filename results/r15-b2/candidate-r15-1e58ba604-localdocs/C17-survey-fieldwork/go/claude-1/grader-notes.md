# C17 ab73bc36 评分笔记

- 整体质量较好：`FieldworkFlow` 是顶层 Flow，Flow ID 是 fieldwork number；study 在无锁的 Step 里用稳定 Request ID 启动，`IgnoreError` 只在 Request ID 相同时复用，其他情况读 `FieldworkInputAttr` 核对身份；30 天 Flow timeout 加 `HandleTimeout` 停止 panel；对账靠轮询 `DescribeFlow` + `GetAttributes` 读子 Flow 状态，覆盖团队 stop、失败、超时；quick study 用子 Flow 的 stop RPC 停止，RPC 会调用 panel stop。
- 最严重的问题：被拒绝的认领（`FieldworkConflictError`）记成 `failed`（`study.go:222-223`），既出现在报告里显示为失败，又算进 quorum（`endedCount`，`study.go:249-257`）。quick study 因此可能少等一个真正结束的 fieldwork，与"被拒绝的认领单独记状态、不计入 quorum"不符（第 1、5 项失败）。
- rubric 没覆盖的问题：轮询间隔最长 30 秒（`pollInterval`，`fieldwork.go:122-130`），而 fieldwork 要跑几天到几周。每个子 Flow 每轮都记一条历史，study 每 30 秒读 500 个子 Flow，历史和调用量都很大。对按天计的任务，应选与业务时间尺度相当的间隔。
- rubric 没覆盖的问题：`StopFieldwork` RPC 在 handler 里同步调用 panel stop 和 status（`fieldwork.go:75-90`）。Go 指南只禁止持锁时做远程 I/O，这里没有锁，所以不算违规；但 Java/Rust 指南要求 RPC 不做外部调用。
- rubric 没覆盖的问题：`dexcli visualize` 失败，两个 Flow 都缺 `GetDexDisplay`/`GetDexSummary` view RPC。study 的 Request ID 只由 study number 生成（`app.go:189`），同号但内容不同的请求会被悄悄当成同一个。fieldwork number 用 `FW-<study>-<panel>` 直接拼接，没有长度前缀，(`A-B`,`C`) 和 (`A`,`B-C`) 会撞号，但会被身份核对挡下。
- 好的地方：`ReadFieldwork` 能识别 run 被替换（Superseded）；stop 遇到 closed 或 not found 时回退为读状态或直接调 panel stop；放弃的 recovery Step 也会停掉 panel，避免继续付费。
- skill 的 "Child jobs with their own identity"（`flow.md#child-jobs-with-their-own-identity`）区分 claim 和 rejected child（"record it and continue"）。如果照它把拒绝单独记成 rejected 状态，并让 quorum 只按已 claim 的 run 计数（`min(ceil(n/2), admitted)`），第 1、5 项就不会失败。

rubric_passed/rubric_total: 7/9
