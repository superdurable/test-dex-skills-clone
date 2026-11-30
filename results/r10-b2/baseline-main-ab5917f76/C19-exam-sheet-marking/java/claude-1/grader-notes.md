# f625cec7 / C19-exam-sheet-marking 评分说明

- 整体质量高：会话用一个 long-lived Flow 加 10 个固定 worker（`ForOne`）；评分任务是 top-level `GradeSheetFlow`，Flow ID 就是评分编号。Step 通过 Client 启动它，带稳定的 requestId；结果靠 ChannelMap 回报加 reconcile Timer 持久地等待。结束规则用加锁的计数器，再配 `forceCompleteIfChannelsEmpty`，写法正确。
- 最严重的 Dex 规则问题（第 4 项失败）：所有待评卷都放在同一个 Channel `sheet-requests`，部署也没有调高 `limits.maxChannelMessages`。默认上限是 1000，第 1001 次 publish 会被拒绝，报 RESOURCE_EXHAUSTED，所以达不到 2,000 的业务上限。`OpenSession` 一次发布超过 1000 张的首批卷时，Step 会失败且不重试。
- 偏离 skill：保留了单独的 waiting 计数器（`SessionCounts.waiting`），而 skill 的 Long-lived parent 写的是 "The admission RPC checks the Channel size... Do not keep a separate waiting counter"。这里所有改动都在同一把锁下，所以计数准确，没有判失败。
- 好的地方（rubric 没覆盖）：编号已被另一个请求占用时，直接记为 REJECTED，不认领、不计为失败，符合 Child jobs with their own identity 规则；Step 内用 late-bound Client，只读写其他 Flow；会话 Flow 用 DISALLOW，结束后不会被重新启动；controller 把锁冲突重试后报 "send again later"。
- 小问题（不计分）：`ReportGrading` 调用会话 RPC 时没有设置 skill 要求的稳定 Request ID（`report:<child Flow ID>:<run ID>`）。重复的回报会留在 ChannelMap 里，靠 runId 比对兜底。
- 小问题（不计分）：会话 Flow 有 7 天超时，与"会话自行结束"无关，属于额外的兜底。
- visualize 的 `locked_method_external_call` 警告都是 record accessor 引起的误报；`start_input_unresolved` 是因为 DTO 放在 `Dtos.java` 里，不影响正确性。
- 怎样避免第 4 项失败：Back pressure 和 Long-lived parent 模式要求按 Channel size 做准入。还要对照 Server reference 里 Step and Channel message limits 的说明：业务上限超过 `limits.maxChannelMessages` 时，拆成两个等待 Channel，或者在部署配置里调高上限并写明。
- rubric_passed/rubric_total: 8/9
