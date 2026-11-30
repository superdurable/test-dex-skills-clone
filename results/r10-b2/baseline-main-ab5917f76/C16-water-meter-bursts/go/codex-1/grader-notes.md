# C16 bb13cfc6 评分笔记

- 总体质量高：每个 meter 一个 Flow（Flow ID 由 meter ID 派生），唯一消费者 `takeReading` 用 `ForOne()` 按序取 reading，`addConsumption` -> `checkLeak` 两个 Step 顺序执行两次服务调用，最后 `ForceCompleteIfChannelsEmpty` 带回到消费者的 fallback，安静的 meter 不留运行中的 run。
- controller 采用 skill「Drain an external Channel」里的 start-first 写法（先 `StartFlow`，`IDReuseAllowIfNotRunning` + `start:<seq>` RequestID + `IgnoreError`，AlreadyStarted 时 RPC publish，not-active/closing 时重新 start），与 rubric 写的 RPC-first 机制不同，但保证相同（不丢、不报错地接受重发、无竞态），按评分规则第 2 条判通过。
- 未发现 Dex 规则违规。RPC 只 publish，不写 Attribute；schema 完整；Registry 只有一个 Flow 类型。
- 小瑕疵（rubric 未覆盖）：Flow ID 用 meter ID 的 sha256，运维从 Dex Web 里无法直接认出 meter；`GetDexSummary` 与 `GetDexDisplay` 内容重复；controller 的重试循环没有轮数上限，只靠 10s ctx 超时兜底（skill 建议 "repeat a few times"）。
- 与 skill 一致的好做法：controller 在超时时返回 503 "admission unconfirmed; resend"，与 skill 的 "return unconfirmed" 一致；RPC 也带 `publish:<seq>` RequestID。
- 客观检查：compile pass；job.json 的 visualize 总结果是 fail，但失败全部来自 workspace 里 `.local/mod` 的 SDK 模块缓存，方案自己的 `meter/flow.go` visualize pass、0 诊断。
- rubric 遗漏：未检查 Flow ID 的可读性，也未检查 controller 重试是否有上限。

8/8
