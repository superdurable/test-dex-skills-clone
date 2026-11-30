# C17 64f6fe2c 评分说明

- 整体：结构清晰，`FieldworkFlow` 是独立的顶层 Flow（Flow ID = 工作编号），study 在 Execute 里用稳定 Request ID 启动它，用 Timer + `describeFlow` reconcile 记录所有终态。quick study 用子 Flow 的 stop RPC 停止剩下的工作，子 Flow 也调用了 panel stop。没有锁，WaitFor 里不调外部系统，panel 调用都在 Execute。
- 客观检查 compile=fail：`package-lock.json` 和 `package.json` 不一致（lock 里是 typescript 7.0.2 / @types/node 26，package.json 是 ^5.6 / ^24），所以 `npm ci` 失败。我在 scratchpad 副本里用 `npm install` 装好依赖后 `tsc --noEmit` 能通过，代码本身能通过类型检查。
- 最严重的 Dex 规则问题（item 3）：30 天上限没有用 Flow timeout（`startFlow` 的 `timeoutMs` 一处都没设），而是靠 `MonitorFieldwork` 轮询时比较 `deadlineMs`。这需要 Worker 在线才能结束 run，而且在 WaitFor 里用了 `Date.now()`。
- item 1：碰到 `FlowAlreadyStartedError` 就直接 "join"（`study-flow.ts:78-81`），不核对持久化的业务身份，也没有 rejected admission 状态。别人拥有的同号工作会被跟踪、计数，quick study 还会去停止它。
- rubric 没覆盖到的缺点：子 Flow 每次轮询都 `goTo(MonitorFieldwork)`，30 天里最多可能有约 8.6 万次 Step 执行，history 会很长；`StartFieldwork` 重试一小时后转去 `RecordStartFailure`，这时如果 panel 那边其实已经启动，它会一直付费，没人去停；panel 报 failed 时 Flow 仍是 `gracefulComplete`，失败只记在 Attribute 里；quick study 停止后还要等每个子 Flow 都结束才关闭（`AwaitStops`），这比要求的更严。
- rubric 没覆盖到的优点：panel start 的 reference 用 `flowId:runId`，重试同一个 run 保持不变、重开后会换新值；日志里没有重复应用；controller 校验 2 到 500 个 panel，也校验 panel 不能重复。
- 能避免失败的 skill 指引：item 3 对应 `flow.md` 里"Flow 的时间上限用 Flow timeout，不用 Timer/轮询 Step"的规则。item 1 对应 `flow.md#child-jobs-with-their-own-identity`：已经存在的 run 只有持久化业务身份（例如 indexed assignment key Attribute）一致时才认领，否则记为 rejected admission，并且不计入 quorum。
- 7/9
