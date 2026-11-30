总体：设计扎实。FieldworkFlow 是顶层 Flow，Flow ID 就是 fieldwork number；study 用稳定 Request ID 启动，并按持久化的 FieldworkRequestAttr 判断是否接纳；对 claimed run ID 做 reconcile，能覆盖 StopFlow；quick study 的 quorum 计算正确，并通过子 Flow 的 stop RPC 调用 panel stop。panel 调用都放在 Execute 里，没有锁竞争。
最严重的 Dex 规则问题（item 3）：HandleTimeout 返回 GoTo reportOutcome，后者再 GracefulComplete，而 awaitFieldwork 仍是活动 Step。GracefulComplete 要等它结束，所以 30 天到期后仍需要 Worker，还会重复进入 reportOutcome。另外 awaitFieldwork 里用 remaining() 自己实现了一个 30 天截止，与 Flow timeout 重复。
rubric 没覆盖到的问题（不扣分）：
- fieldwork number 格式 `FW-<study>-<panel>` 带歧义（study "A-B" + panel "C" 与 study "A" + panel "B-C" 冲突）。
- 每 10 秒轮询一次，单个 fieldwork 30 天内约 26 万次 Step，乘以 500 个 panel，历史和负载都过重。
- admitPanels 在一个 Execute 里用 goroutine 启动最多 500 个 fieldwork，配了 HeartbeatTimeout 10min 却不发 heartbeat。
- controller 启动 study 的 Request ID 只取自 study number，不同请求复用同一个号码时会静默返回旧 run。
- 子 Flow 用 GracefulComplete 一个 failed outcome 来表示失败，而不是让 Flow 失败（业务上可以接受）。
rubric 没覆盖到的优点：reconcile 按 run ID（DescribeFlowRun）读取，stop RPC 用稳定 Request ID，接纳校验处理了 IgnoreError 只对匹配 Request ID 生效的语义。
客观检查：编译通过；visualize 失败（缺 dex:group/dex:explanation、GetDexDisplay/GetDexSummary、resource_outside_flow_file、hidden_dex_decision），属于 FDG 2.0 编写规范问题。
可避免失败的 skill 指引：SKILL.md 的 Flow timeout 小节（"GracefulComplete from it waits for every other active Step to end"、"Use Handler only to record an outcome or clean up"、"A Fail or Cancel Flow timeout closes the run without a Worker"）。照此做，应让 handler 返回 ForceComplete/ForceFail，或改用 Fail/Cancel 策略。visualize 问题由 references/fdg-authoring.md 覆盖。
8/9
