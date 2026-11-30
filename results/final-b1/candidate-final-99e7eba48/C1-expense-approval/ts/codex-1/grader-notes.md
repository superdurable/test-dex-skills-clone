# f71b9a33 (TypeScript) 评分备注

- 流程结构正确：3 天 AnyOf 且显式检查 `hasTimerFired`、总监无期限等待、稳定支付 reference、长时间重试、所有批准都汇到同一个支付 Step。
- 最严重的问题在第 5 项：决定 RPC 没有 Attribute 锁，也不记录"已决定"，只检查快照后发布。两个同时的决定都会成功，由等待 Step 用 `forOne` 取其中一个。
- 控制器做了补偿：给每个决定生成 UUID，轮询 `claim-state` 最多 30 秒并对比胜者 ID。至多一个决定生效这一点成立，但输家只有在轮询窗口内才被告知，否则得到 `unknown`，保证比 RPC 原子检查加记录弱。
- 第 5 项失败原因 `skill-gap`：dex-sdk/references/core/patterns.md 的 Deferred choice 一节写的是迟到的响应"RPC 成功并发布一个无人消费的消息"，并让需要确定答复的调用方"等待已提交的结果"，正好引向这个设计。skills 里没有"单一胜者的决定 RPC 要锁住状态 Attribute、检查等待值、记录已决定、再发布，让输家直接收到拒绝"这条规则或模式。
- rubric 没覆盖的：控制器用 sleep 轮询而不是 `waitForAttributeMatch` 长轮询；总监身份写死为常量 `finance-director`。
- 3 天期限是常量，没有缩短。

15/16
