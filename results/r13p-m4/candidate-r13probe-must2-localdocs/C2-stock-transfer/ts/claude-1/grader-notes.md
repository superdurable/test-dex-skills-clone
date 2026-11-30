# 68cf6d2d / C2-stock-transfer 评分说明

- 总体：Flow 设计完整且正确。CheckStock 先查库存并以 `refused` 结束；四个 stage 各占一个 Step，每个 1 小时 `totalDurationMs` 后 `ExecuteFailure.proceedTo(MarkFailed)`；`ReverseStages` 按倒序撤销（包括失败的那个 stage，以覆盖 timeout_after_apply），重试 1 天，再失败就进入 `ReversalIncomplete`。
- 引用：`<transferId>:<stage>` 和 `<transferId>:reverse:<stage>`，在重试和 Worker 重启之间保持稳定，每个操作各不相同。services-summary 显示 `applied_more_than_once` 为空。
- 状态：`transfer-status` Attribute 区分 in_progress（启动时用 `InitialAttribute` 写入）、completed、refused、failed。Controller 用 `startFlow` 加 `getAttributes` 访问同一个 Flow ID。
- 客观检查：compile 为 fail。我在副本里核实了原因：`package-lock.json` 和 `package.json` 不一致（lock 里是 typescript ^7.0.2、@types/node ^26.6.11，package.json 里是 ^5.6.0 / ^24.0.0），所以 `npm ci` 直接拒绝安装。删掉 lock 再 `npm install` 后，`tsc --noEmit` 能通过（typescript 5.9.3），代码本身没有类型错误。这是交付物的问题：改 package.json 之后没有重新生成 lock 文件。
- 最严重的 Dex 规则问题：无。小瑕疵：stage 刚耗尽重试，MarkFailed 就把状态设成 `failed`，这时撤销还在进行，员工只能从 `transfer-detail` 看出撤销是否完成。`ReverseStages` 设了 `heartbeatTimeoutMs`，但从不发 heartbeat；执行时间最多约 60s，所以没有实际影响。
- rubric 没有覆盖的地方：好的一面，CheckStock 的 get_stock 不可用时也走失败路由（stage=0，不执行任何撤销）；start 带 `requestId` 和 `ignoreAlreadyStarted`，重复提交是安全的。坏的一面，lock 文件不一致导致 compile 失败，rubric 不扣分，只体现在客观结果里。
- 可避免的失败：skills 里没有直接要求用 `npm ci` 做干净安装。README 只说 lockfile 是权威来源（"lockfile remain authoritative"）。照这条，改 package.json 后同步更新 lock 文件，再做一次干净安装和 typecheck，就能避免这次 compile 失败。
- rubric_passed/rubric_total: 14/14
