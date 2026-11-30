# C16 / 1b83f2f3 评分说明

- 总体质量高。每个 meter 一个短 Flow（`meter-<id>`），队列 Channel 只有一个消费者 `recordConsumption`（`ForOne`）。`checkLeak` 用 `ForceCompleteIfChannelsEmpty` 原子关闭，fallback 回到消费 Step。编译和 visualize 都通过，没有诊断。
- 控制器先 start 再 publish，与 rubric 写的"先 publish"顺序相反。但它带 `IDReuseAllowIfNotRunning`、按 reading 生成的 Request ID 和 `IgnoreError`，`FlowAlreadyStartedError` 时转去 publish，not-active 时重新 start。这正是 skills `go/patterns.md` 里 external-publishing 条目写的 start-first 形式。SDK `options.go:385` 确认 `IgnoreError` 只在 Request ID 匹配时才返回已有 run，所以不会吞掉读数，保证与参考答案相同，判通过。
- 最严重的 Dex 规则问题：无硬性违规。较弱的一点是 `ProceedToOnExecuteFailure` 跳到 `quarantineReading`。默认 4h 重试用尽后，读数只计入 `failed` 就继续往下处理。对来自 Channel 的读数，quarantine 收到的 Step 输入是 `Reading{}`，读数内容（meterId/seq）完全丢失，与"每条读数都要计入用量"有张力。README 把它写成了假设，rubric 没有覆盖。
- rubric 没覆盖的其他问题：没有校验空 meter ID。空 ID 的 start 输入会被当成"从队列取"，run 停在 `ForOne` 上一直不关，违背"安静 meter 不留运行"。RPC 也不做校验（rubric 允许）。
- rubric 没覆盖的优点：`GetDexDisplay` 和 `GetDexSummary` 带 `dex:field`；`Progress` 区分 active；demo 每条读数都发两次，验证去重；控制器重试有上限，并会报"unconfirmed"。
- 避免上述问题可遵循的 skill 指引：在 RPC 或控制器边界校验输入（Root Flow admission 和 RPC validate-then-publish）；失败路径要把无法处理的业务数据保存下来（存入 Attribute 或交给人工），不要只计数。
- rubric_passed/rubric_total: 8/8
