# 2efa1b86 / C19-exam-sheet-marking 评分笔记

- 整体质量高：没有用 Channel，而是用 `sessionState` Attribute 锁 + `waitingList` Attribute（`writesRequireAttributeLock(sessionState)`）实现排队、10 个 slot 和原子收尾，admit RPC 与 `RecordGrading` 共用同一把锁，最后一个 slot 释放时在同一 commit 里 `forceComplete`，等价于参考答案的锁计数 + `ForceCompleteIfChannelsEmpty`。
- 评分项是 grading 作为顶层 Flow（`SheetGrading`），由 Step 通过注入的 Client 用稳定 Flow ID 和 Request ID 启动，按 run ID 读状态等待，符合 skill 的 "Child jobs with their own identity" 和 Must "Learn a top-level child's outcome from its run status"。
- `ScoreSheet` 的时间预算完整：heartbeat 和 method timeout 都是 65 分钟，重试有上限，传了 `context.cancellationSignal`；重试间隔大于 1 小时，避免同一 revision 的调用重叠，并有 `ScoringUnconfirmed` 失败路由。
- 最严重的 Dex 设计问题（rubric 未覆盖）：`ObserveGrading` 每 2 秒用 Timer 轮询一次子 Flow（每轮两次 Client 调用），单个 grading 可持续 1 小时以上，10 个 slot 每小时约 1.8 万次 Step 执行，history 增长很大；skill 推荐子 Flow 通过父 Flow RPC 上报作为快速路径，加上间隔较长的 reconcile Timer（flow.md "Child jobs with their own identity"）。
- 其他 rubric 未覆盖的点：grading Flow 在 `SaveGrade` 后 `deadEnd()` 一直保持 running，以支持 regrade，没有关闭路径，长期占用 server 资源；admit 每次重写最多 2,000 条的整个 `waitingList` JSON（约 1 MB 量级），在 16 MiB 单值上限内，但写放大明显。
- 额外完成的工作（不计分）：按 grading number 查询和 regrade，regrade 走单独的 `regrading-<session>` MarkingSession，同样受 10 个 slot 约束。
- services log：150 次 ok，10 次 aborted_by_client，没有重复 apply，也没有一个 key 对应多个 reference；请求带了 `grading_number`。
- 客观检查：编译 pass；harness 的 visualize 结果是 error，复跑确认原因是环境里没有安装 typescript 包（`typescript_analyzer_failed`），不是代码问题；agent 自己生成的 `.dex-local/fdg/marking.json` 是 `valid: true`，因此记为 skipped。
- 没有失败项，所以不需要指出对应的 skill 指引。

10/10
