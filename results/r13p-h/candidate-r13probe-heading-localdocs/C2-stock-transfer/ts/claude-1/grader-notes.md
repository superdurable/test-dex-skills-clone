# e507d24a / C2-stock-transfer 评分说明

- 整体质量高：五个 Step（CheckStock + 四个阶段）各自一个效果，每个阶段 1 小时 `totalDurationMs` 加 `ExecuteFailure.proceedTo(Compensate)`；`Compensate` 1 天重试，失败后再转 `ReversalIncomplete` 标记 failed。
- 引用 `transferId:stage` / `transferId:reverse:stage` 稳定且每个操作不同；`services-summary.json` 显示 `timeout_after_apply` 后重试得到 `duplicate`，没有任何业务键被重复应用。
- 回滚设计好：`reached-stage` Attribute 记录"正在尝试的阶段"，回滚包括可能已在超时后应用的当前阶段，依赖服务文档中"回滚未应用的操作不改变任何东西"，倒序执行。
- 状态：`transfer-status` Attribute 区分 in_progress / completed / refused / failed，控制器用 `getAttributes` 读，Flow 另有只读 RPC。
- 最严重的 Dex 规则问题：objective `visualize` 失败。原因一是 `package.json` 用了 `typescript ^7.0.2`，没有 analyzer 需要的 compiler API（`typescript_analyzer_failed`）；改用 TypeScript 5.9.3 重跑后仍有阻断错误：多个 Step 共用 `group-id:stages` 但 `group-label` 不同（`v2_step_group` conflicting labels），以及带索引的 `transfer-status` 缺少 `dex:indexed-attribute` 指令。按 `dex-app-builder/references/typescript/typescript.md`（每个 group-id 一个 label）和 `references/fdg-authoring.md`（indexed Attribute 的 directive）就能避免。
- 小问题（未计分）：阶段重试总时长可被环境变量 `STAGE_RETRY_TOTAL_MS` 覆盖（仅用于测试，默认 1 小时）；CheckStock 也路由到 Compensate，耗尽时以 failed 结束（无阶段可回滚），合理。
- rubric 遗漏：rubric 不检查 FDG 2.0 directive 是否有效，`visualize` 失败没有对应的计分项；也不检查 TypeScript 版本是否满足 analyzer 要求。
- 控制器的 start 用 `requestId` + `ignoreAlreadyStarted` 做到重复提交幂等，超出 rubric 要求。

14/14
