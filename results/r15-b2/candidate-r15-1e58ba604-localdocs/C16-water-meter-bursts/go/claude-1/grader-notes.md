# b25a9705 / C16-water-meter-bursts 评分笔记

- 整体质量高：每个 meter 一个 Flow（`meter-<id>`），单一 Channel `Readings` 由唯一 Step `handleReading` 用 `ForOne` 消费，处理完返回 `ForceCompleteIfChannelsEmpty` 并回退到自身；两个 service 调用都在 Execute，reference 为 `meterId:sequence`。服务日志 50 条 add_reading 无重复应用。
- Controller 采用 "先 StartFlow、AlreadyStarted 再 publish、NotActive/NotFound 再 start" 的顺序（与 reference 的先 publish 相反）。配合 `IDReuseAllowIfNotRunning`、稳定 RequestID 和 `AlreadyStarted.IgnoreError`，保证不丢 reading、完成后可重启、重发已启动 run 的 reading 返回成功，判为等价通过。代价是 burst 期间每条 reading 都多一次 StartFlow 往返。
- 最严重的 Dex 规则问题：Flow 缺少 FDG 2.0 必需的 view RPC `GetDexDisplay` / `GetDexSummary`，`dexcli visualize` 报 2 个 `v2_view_rpc` error（objective visualize fail）。rubric 没有覆盖这一点。遵循 `dex-app-builder/references/fdg-authoring.md` 中 view RPC 的要求即可避免。
- rubric 未覆盖的其他问题：`LastSequence` 未设置时 `getInt` 返回 0，若某 run 的第一条 reading 的 sequence 为 0，`last == r.Sequence` 会把它当作重发跳过，不写 consumption 记录（flow.go:139-147）；用 `AttributeNotFoundError` 区分 "未设置" 即可。
- `Controller.Progress` 注释称 "without a Worker (works on the latest run)" 不准确：RPC 需要 Worker，run 完成后 RPC 返回 not-active；若要在 run 结束后仍可读 done count，应改用 `Client.GetAttributes`（skills 的 Client Attribute read 指引）。Progress 中 `FlowNotFoundError` 分支是死代码。
- RPC `SubmitReading` 不做任何校验（controller 只校验 meterId 非空），可接受但不如 reference 严谨。
- rubric 未区分的优点：额外记录 leak-suspected 计数与 pending 数，GetProgress 用只读 RPC 读取 pending Channel 消息符合 skills 中 "需要 pending messages 时用 read-only RPC" 的指引。

rubric_passed/rubric_total: 8/8
