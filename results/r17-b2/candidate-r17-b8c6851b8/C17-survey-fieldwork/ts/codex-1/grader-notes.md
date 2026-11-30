# 75c01166 / C17-survey-fieldwork 评分笔记

- 整体质量高：`Fieldwork` 是顶层 Flow，Flow ID 只由 fieldwork number 派生（`fieldwork-<base64url>`）；study 通过 Client 用绑定完整请求的 Request ID 加 `ignoreAlreadyStarted` 启动；遇到已启动时按持久化的 `request` Attribute 判断是否认领，不匹配就记成 `not_admitted`。
- 跟踪方式：按认领的 run ID 用 `describeFlow` 做 reconcile 读，团队手动 StopFlow 或 terminate 的 run 也能看到终态（记为 failed run-unavailable）。全量 study 和快速 study 的计数都按 panel 下标去重，未准入的 panel 不计入。
- 停止路径：带 run ID 的 `requestStop` RPC 唤醒子 Flow，子 Flow 的 `StopPanel` 调用 panel 的 stop 接口；study 等每个 stop 确认终态后才关闭，并只把带 quick-study 原因的停止列为 stopped。
- 所有 panel 调用和 Client 调用都在 Execute 里；WaitFor 只用 Timer 或 Channel；唯一的锁在很短的 RPC 上，Step 遇到拒绝会重试。
- 没有发现严重的 Dex 规则违规。
- rubric 没覆盖的风险：`StartPanel` 遇到服务错误时会无限自循环，而且它不监听停止信号。如果 panel 服务一直不可用，30 天超时信号和 quick-study 停止都会排队等待，fieldwork 不会按时结束，study 也会一直等 `ConfirmFieldworkStop`。同理，`StopPanel` 在服务不可用时也会一直重试。
- rubric 没覆盖的风险：panel 报告失败时，子 Flow 以 completed 结束，失败只记在 `outcome` 里，Flow 本身不是 failed。业务上信息完整，这里按等价表示给了通过；团队只看 Flow 状态时可能误读。
- 客观检查：compile 通过；`job.json` 里 visualize 是 `error`，而且 visualizeFiles 为空，看起来是 harness 出错，所以 score.json 记为 skipped。工作区自带的 `.dex/graphs/*.json` 显示 `valid: true`。
- 服务日志里 `verify-...-direct` 用两个 reference 各生效一次，这是 agent 自己验证直接启动和重试的结果，不是 study 路径的重复启动。
- 对应 skill 指引：每个等待步骤都让外部调用重试和停止信号并行（`Wait.anyOf` 加停止 Channel），就能避开上面第一条风险。

9/9
