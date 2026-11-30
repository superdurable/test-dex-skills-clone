# 72dc7cee (TypeScript) grader notes

- 总体质量高：顶层 GradeSheetFlow + 单一 DispatchSheets 调度，与 ed33a226 结构几乎相同；限 10、2,000 上限（submitted-total 锁 + 起始 Attribute）、原子结束都成立；OpenSession 对所有首批都在发布的同一结果里返回 forceCompleteIfChannelsEmpty；已核对 server-zd origin/main 的 step_decisions.rs：先应用本 Step 的 publish 再检查 pending_count，所以非空首批走 fallback，不会丢失（但这依赖服务端细节，写法不如参考答案清楚，core/channel.md:32 也提醒过）。
- 评分失败走 RecordScoringFailure 再上报，槽位不泄漏；上报 Step 重试预算 24h。
- 残余风险（rubric 未覆盖）：没有 reconcile Timer，也没有子 Flow timeout；子 Flow 被外部 stop 时槽位永久占用（core/flow.md:91、:111）。
- initialSessionAttributes 会把首批截断到 2,000 并静默去重；控制器已先拒绝 >2000，影响很小。
- DexRuntimeHolder 是构造后注入；Worker 在 holder.set 之前已启动，早到的任务会失败重试。
- 没有失败项。
- rubric_passed/rubric_total: 9/9
