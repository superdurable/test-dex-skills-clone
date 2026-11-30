# f641171c / C19-exam-sheet-marking 评分笔记

- 总体质量高：采用 skill `flow.md`「Child jobs with their own identity」的 top-level 子 Flow 方案，`StartGrading` 用稳定 Flow ID `grading-<number>`、Request ID 和身份核对启动，`AwaitGrading` 用 `REPORTS.for_one` + reconcile Timer 持久等待，子 Flow 超时 75 分钟长于重试预算 65 分钟。
- 等待队列没有用 Channel，而是放在加锁的 `SESSION` Attribute 里（`waiting` 列表）；接收、上限 2,000、10 个名额和结束判断都在同一把锁下完成，属于 skill 所说的「locked reservation」，与参考方案的保证等价，所以第 2–5、7 项按等价机制通过。
- 加锁的 `RecordGrading` 不调用外部系统，调 Client 的 `StartGrading`/`AwaitGrading` 不持锁，符合 `attribute.md` 关于锁与外部调用的规则。
- 最严重的 Dex 规则问题（都不影响评分）：等待队列是一个最多 2,000 条的单个 Attribute 值，每次 `submit_sheet` 和每次完成都整体读写，偏离「Use a Channel for queued intent」，突发提交时锁竞争和写放大较大；`dexcli visualize` 也给出 `lock_requirement_not_declared` 警告（未声明 `writes_require_lock`）。
- 次要问题：已存在但身份不符的 grading run 被记为 `failed` 并计数（processes.py:218），而 skill 要求记成单独的 rejected 状态、不计入 ended/failed；reconcile 间隔 15 秒，一小时的评分每张卷会产生约 240 次 `AwaitGrading` Step 执行，history 增长偏多。
- 子 Flow 的 `ReportScore` 在锁冲突重试耗尽后会让 grading Flow 以失败结束（分数已保存，父 Flow 靠 reconcile 仍记为 graded），marker 看到的状态会是失败，属于边界瑕疵。
- rubric 遗漏：没有考察等待队列放进单个大 Attribute 的写放大，也没有考察 reconcile 轮询间隔带来的 history 成本；额外的 regrade 协调器（`regrading-<number>`）设计完整，rubric 未计分。
- 若遵循 `channel.md`「Use a Channel for queued intent」并按 `patterns.md` Short-lived parent 骨架用 `ForceCompleteIfChannelsEmpty`，可避免大 Attribute 队列；若遵循 `flow.md` 的 rejected admission 规则，可避免把身份不符计成 failed。

rubric_passed/rubric_total: 9/9
