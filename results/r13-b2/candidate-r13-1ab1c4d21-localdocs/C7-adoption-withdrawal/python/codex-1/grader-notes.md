# 0cfe11e1 / C7-adoption-withdrawal 评分备注

- 总体质量高：两个顶层 Flow（`AdoptionApplicationFlow`、`HomeVisitFlow`）在同一 Registry；visit 由 Step 通过 Client 以稳定 Flow ID + request ID 启动并 pin run ID，Timer 轮询 read-only `read_visit` 对账（skill 的 direct-record 变体）。所有外部调用都在 Execute，wait_for 只建 Timer/Channel。compile 与 visualize 均 pass（两个 `lock_requirement_not_declared` warning，实际所有写都共用同一把 Attribute lock）。
- 停止 visit 没用 `StopFlow`，而是调用 visit Flow 自己的 `stop_visit` RPC：取消所有 Step、在服务端 cancel（booking 在途时 cancel→同 reference 再 book→再 cancel），然后关闭 visit Flow；application 在 `ConfirmVisitStopped` 等 visit 关闭后才结束。按「不同机制、同等保证」判 item 4 通过。
- 优先级采用 skill 的第三种定义（locked round：决策窗口关闭前被接纳的事件按业务等级排序），README 写明 1 秒仲裁窗口；decide 只记录一个候选并回 "accepted"，仲裁 Step 在同一把锁下先看 withdrawing。rubric 只列了 (a)(b) 两种定义，没覆盖这种 skill 明确认可的做法，按 skill 判通过。
- 最值得注意的问题（未扣分）：21 天上限用 Worker 执行的 `VisitDeadline` Step 代替 Flow timeout。它在服务端 cancel 并关闭 Flow，业务上更完整，但依赖 Worker 在线以及 cancel 成功；`CancelVisit` 的 retry 总时长 22 天，最坏情况会远超 21 天。skill 的 child-job 伪代码写的是 start 时加 "Flow timeout = the job's limit"，按它加上 Flow timeout 作为兜底就能拿到服务端的硬保证。
- 次要问题：`VisitJobs.client` 在构造后赋值（controller.py:50），和 reference 的 holder 做法一样，但严格说属于构造后注入；decide 回 "accepted" 后仍可能被 1 秒内的 withdrawal 推翻，README 已说明用 status 看最终结果。
- rubric 漏掉的点：没考察轮询间隔（这里 60 秒，21 天约 3 万个 Step 的 history 成本）；没考察 visit number 冲突（这里有 `visit_conflict` 分支）、visit 团队重试（`retry-visit` 新 run 新 reference，服务日志中两个 `-independent` 号码各被预订两次正是这种有意的重试，先 cancel 再重订）。
- 服务日志：199 次请求，无同一 reference 重复生效；cancel 9 次 applied，覆盖 withdrawal 与在途 booking 的情况。

rubric_passed/rubric_total: 14/14
