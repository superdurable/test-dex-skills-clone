# 0204a57f (Go) grader notes

- Flow 本身正确且简洁：单 Step `HandleReading`，start reading 跳过等待，否则 `readings.ForOne()`，处理后 `ForceCompleteIfChannelsEmpty` 回到自己，和参考设计一致。
- 最严重问题在 controller `submit`（main.go:106-148）：接受 reading 之后又轮询 `progress.LastSequence == r.Sequence` 来"确认处理完"；100ms 轮询很容易错过，run 完成后 break 回到外层循环重新 StartFlow。结果：不是启动者的 reading 会开一个新 run 把已处理的旧 reading 再处理一遍（leak check 乱序、done count 重置）；启动者 reading 因 RequestID 命中一直拿回同一个已完成 run，空转到 2 分钟超时返回 503，网关会当作未接受而重发。
- start-first（而非 RPC-first）本身可接受：AllowIfNotRunning + RequestID + IgnoreError，AlreadyStarted 时转 RPC，inactive/closing 时回到 start。
- 其他小问题：RPC 不做校验（校验在 HTTP handler 里，可接受）；`GetDexSummary/Display` 为空；consumption 只传 Reading 而没有显式构造 reference，算通过。
- item 4 失败 — `agent-slip`：`dex-sdk/references/core/error-handling.md` "Start identity and duplicate starts" 写明 Success 后不要 reread status 去验证，等待超时"Never start a replacement"；`patterns.md` "Drain an external Channel" 的 controller 只是 RPC/start 后返回，不做后续轮询。
- 次要 skill 观察（非本次失败原因）：error-handling.md "Start first; reconcile only after an error" 与 drain 模式的 "try invokeRPC first" 表述方向相反，容易让 agent 选 start-first。

7/8
