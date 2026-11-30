# C6-print-order / 9af96f11 评分笔记

- 整体质量高：`src/flow.rs` 采用 Join fork + `go_to_many` 的 Await Parallel Steps 设计，与参考答案同构；compile 和 `dexcli visualize` 都通过，无诊断。
- `RenderPhoto` 在 Execute 中渲染，设置 1 小时 `total_duration` 重试以及 600s 的 method/heartbeat timeout，正确处理了"每张几分钟"和默认 heartbeat 过短的陷阱。
- 每个分支用 `end_branch` 汇报一次结果，`PackOrder` 用 `for_all_branches` 等待全部分支，再按 position 排序生成 summary，满足"恰好一次"。
- 分支输入只有 position、单张 Photo 和 JoinRound，输入有界；分支集合只由输入决定，满足确定性。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：`Order` 输入不含订单号，订单号只作为 Flow ID 由 CLI 参数传入；summary 同时写 Attribute 和 run output，略有冗余但无害。
- 加分项（rubric 未覆盖）：start 使用 `request_id` + `IdReusePolicy::Disallow` + `ignore_already_started`，安全重试 start；read 能区分 failed，避免把失败订单误报为 ready；Worker 并发设为 256 以容纳 200 个分支。
- controller 用 `get_attributes` 读 summary 而非 wait-for-result，按 rubric 第 8 项属于允许的 Attribute 读取。
- 无失败项，无需额外 skill 指引。

11/11
