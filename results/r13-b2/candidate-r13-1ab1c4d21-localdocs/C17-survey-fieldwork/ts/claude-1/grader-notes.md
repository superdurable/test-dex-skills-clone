# C17-survey-fieldwork / f7e234f7 评分笔记

- 整体质量：结构清晰。`FieldworkFlow` 是独立的顶层 Flow，Flow ID 就是 fieldwork number。panel start 用 `flowId:runId` 作 reference，用持久 Timer 轮询 status，用 `requestStop` RPC 让子 Flow 走自己的 Step 停下。`StudyFlow` 先用 `goToMany` 并行启动所有子 Flow，再用 `waitForFlow` 观察终态并发布到 Channel，满足 quorum 后停掉其余 fieldwork 并同时调用 panel stop。服务日志里没有重复 apply，也没有一个业务键对应多个 reference。compile 通过，visualize 失败。
- 最严重的 Dex 规则违规（item 1）：`startFieldwork` 捕获 `FlowAlreadyStartedError` 后直接"加入"别人启动的运行（`fieldwork-flow.ts:132-133`），没有核对存储的业务身份（`fieldwork-input` Attribute 虽然存在，但没有读取校验）。所以别的团队用同一个 fieldwork number 启动的运行会被 study 跟踪、计入 quorum，quick study 还会把它停掉。按 `flow.md#child-jobs-with-their-own-identity`，应先读已有运行的业务身份，只在匹配时 claim，否则记成 rejected admission。
- item 3 失败：Flow timeout 设为 31 天（`FIELDWORK_MAX_MS + 24h`），30 天到期靠 poll Step 的 Timer 判断 `expired` 来结束，这需要 Worker 在线，正是 rubric 所说的"用 Timer Step 代替 Flow timeout"。按 skill 的 Flow timeout 指引，应把 Flow timeout 直接设为 30 天；Handler 里调用 panel stop 是推荐做法。
- visualize 错误：`hidden_dex_decision` 是因为 Execute 和 handleTimeout 通过 `finish()` 辅助函数返回决策，`dynamic_class` 是因为 Step 构造函数注入了 provider 闭包并调用 `this.client()`。按 `fdg-authoring.md` 应直接返回 `forceComplete(...)`，provider 只作字段读取。rubric 不给这两条评分。
- rubric 没覆盖的问题（不利）：轮询间隔默认 10 秒（`FIELDWORK_POLL_MS`），`WatchFieldwork` 每 25 秒自循环一次 long-poll。fieldwork 要跑几天到几周，500 个 panel 会产生海量 Step 执行和 status 调用。参考答案每 6 小时查一次。
- rubric 没覆盖的问题（不利）：study 结束后 `deadEnd` 让 Flow 一直保持打开，用来规避保留期，Flow 永不关闭。`ReportPanelFailure` 在重试耗尽时会把仍在运行的子 Flow 记为 failed，quick study 之后也不会再去停它，这属于边缘情况。
- rubric 没覆盖的优点：quick 停止时，如果 stop 的回答显示已经自然结束，会改记为 ended；对还没启动的子 Flow 也直接调用 panel stop，利用"先 stop 后 start"的语义防止付费泄漏。
- 7/9
