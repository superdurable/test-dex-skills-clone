# 17e038d4 · C20-travel-assistant 评分备注

- 总体质量较高：手写 Flow `TravelConversation`，所有短状态转换共用 `conversation.lock()`，模型调用和提交拆成两个 Step（`WriteAnswer`/`RecordAnswer`），所以 Stop 不用等模型；card action 单独一个 Step，同一 reference 重试，服务日志证明 `timeout_after_apply` 之后的重试被服务去重（`duplicate`），没有重复扣款。
- 最严重的问题（item 7）：Stop 发生在 approval 或 lookup 阶段时，`finish()` 直接丢掉 `active.tool`（flow.ts:58-62、431），没有把从未开始的调用记为 canceled；员工刷新后，history 里只看到一条空的 stopped 回复，看不到被放弃的那次订票提议。
- 次要问题（rubric 没覆盖）：`RetryCardAction` 会无限重试，没有 `outcome_unknown` 出口；booking service 长时间不可用时，这一轮会一直停在 settling，Stop 也解不开，后面排队的消息全被挡住。
- 次要问题：完整对话状态（最多 128 条、每条 8 KiB 的队列，加上 recent 和 summary）放在一个 JSON Attribute 里，每个 Step 都整体重写；一轮只支持一个 tool call，tool result 之后模型再请求 tool 会直接报错，走 `AnswerFailed`。
- 设计取舍：较早的历史存进本地 SQLite（`archive.ts`），由 Flow 推进 `archivedThrough` 水位；按 rule 6 可以接受，但只能跑一个应用副本（README 已说明），而且备份必须同时包含 Dex 数据和 SQLite 文件。
- rubric 没覆盖的优点：Stop 和 approval RPC 都绑定 turnId/requestId，过期的操作返回 409；`RecordToolResult` 校验 requestId；Stream 草稿带 turn、segment、attempt 标记；controller 对 RPC 重试使用稳定的 `requestId`。
- 对应的 skill 指引：`patterns.md#durable-ai-agents` 的 Stop 解析清单要求"把从未开始的调用写成 canceled 结果、清除 pending approval、把这一轮标记为 stopped"，照做就能通过 item 7；card 写操作的"单次 attempt + 结果不确定时记录 unknown"指引能避免无限重试把收件箱挡住。
- `dexcli visualize` 报 error，本用例不计分；typecheck 通过。

rubric_passed/rubric_total = 9/10
