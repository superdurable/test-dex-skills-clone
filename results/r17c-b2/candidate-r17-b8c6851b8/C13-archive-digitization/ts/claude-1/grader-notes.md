# C13 archive digitization / 071cb0cf 评分说明

- 整体质量高：`DigitizationFlow`（`src/flow.ts`）用 `goToMany` 同时启动 `ProcessOcrBox` 和 `ProcessColorCorrectionBox`。每个 Step 执行一次只处理一个 box，然后 `goTo` 到自己并把 box 号加一。1 分钟的间隔放在 WaitFor 的 Timer 里。stop RPC 按 kind 写入持久的 stop Attribute，Execute 在调用服务前检查它。
- 结束时的 join 没有用"两个分支都 `gracefulComplete`"，而是 `FinishKind`/`FailKind` 锁住两个 `<kind>-state` Attribute：先结束的分支返回 `deadEnd`，后结束的返回 `gracefulComplete`。这符合 skill 的锁规则（先拿到全部锁，再取 snapshot），保证相同，所以判通过。
- 服务调用使用调用方选择的 reference `${flowId}:${kind}:${box}`，并把 `context.cancellationSignal` 传给 `node:http`。services-log 显示 8 次请求都是 applied，没有重复 apply，每个 box 只有一个 reference，同一 kind 的两个 box 之间间隔约 60 秒。
- 第 11 项：heartbeat 超时和 method 超时都设为 2 小时，retry 有上限（总时长 7 天），失败路由到 `FailKind`，它结束这个分支（记为 stopped 并附 note），不会重新进入同一个 Step。7 天的重试预算偏长，但有界。
- 最严重的 Dex 规则问题：没有违规。客观检查中 `dexcli visualize` 的结果是 `error`（job.json 里没有诊断信息），score.json 记为 fail。可能原因是 Step 跳转目标由运行时值决定（`new StepRef(this.kind === "ocr" ? ...)`），以及只有 `StartDigitization` 带 `dex:group`/`dex:explanation`。这只是推测，未验证。
- rubric 没覆盖的优点：`stoppedEarly` 也涵盖服务长时间失败的情况，并记录原因；stop RPC 可以只停一个 kind；启动用 `requestId` 加 `ignoreAlreadyStarted`，重复启动是幂等的。
- rubric 没覆盖的缺点：`req.setTimeout(0)` 关掉了 socket 超时，没有客户端级别的超时（不计分，靠 Step 超时加取消来兜底）；stoppedEarly 没有区分"人工停止"和"服务失败"，要看 note 才知道。
- 能避免 visualize 问题的 skill 指引：Step 跳转目标写成静态的 Step 类型，并给每个 Step 加上 explanation 指令（FDG 规则）。

11/11
