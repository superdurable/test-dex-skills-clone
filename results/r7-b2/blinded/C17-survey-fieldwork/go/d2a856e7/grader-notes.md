# C17 d2a856e7 评分笔记

- 总体：结构正确。fieldwork 是独立的 top-level Flow，Flow ID 就是 fieldwork number，用稳定 RequestID + IgnoreError + IDReuseDisallow 启动。fieldwork 用 report RPC 写入 Channel 上报，再加 6 小时的 reconcile Timer。quick study 收尾时逐个 StopFlow。编译和 visualize 都通过。
- 最严重的 Dex 规则问题：30 天上限用 Flow 内并行的 `enforceFieldworkDeadline` Timer Step 实现，没有用 Flow timeout。成功路径返回 `GracefulComplete`（fieldwork.go:225），而 GracefulComplete 要等其他 active Step 结束，所以成功的 fieldwork 会一直 running 到第 30 天，然后被改写成 failed 并 ForceFail（fieldwork.go:172-183）。fieldwork 团队查到的每个成功 fieldwork 最后都是"超时失败"。study 先收到 completed 报告，所以 study 的报告不受影响，这个 bug 因此被掩盖了。
- 第二个问题：id 冲突时不做 admission 判断。别的请求已占用的 number 返回 FlowAlreadyStartedError，launchFieldwork 直接返回错误（study.go:144-146）。重试耗尽后整个 study 失败，已经启动的其他 fieldwork 继续运行、继续付钱，没有 business identity 校验，也没有 rejected 记录。
- 次要问题：fieldwork number 是 `fieldwork-<study>-<panel>`，没有长度前缀，(`A-B`,`C`) 和 (`A`,`B-C`) 会撞号，撞号后就走到上一条的路径。StopFlow 和 DescribeFlow 作用于最新 run，不做 run 隔离（按 rubric 不计分）。`SetFieldworkFlow` 是构造后注入，违反仓库的 constructor injection 规则（rubric 未覆盖）。
- rubric 漏掉的点：rubric 只检查"start 时设置 30 天 Flow timeout"，没有检查替代机制和 GracefulComplete 的交互；这个缺陷靠第 2 项才扣到分。另外 reconcile 间隔 6 小时，team stop 最多晚 6 小时才被发现，可以接受。
- 本可避免失败的 skill 指导：
  - `flow.md#child-jobs-with-their-own-identity` 写明"Give every child its own Flow timeout"，伪代码里也是 `Flow timeout = the job's limit`。照做就不会有并行 Timer Step，也就没有 GracefulComplete 卡住的问题（第 2 项）。`step.md` 也说明 GracefulComplete 要等所有分支结束。
  - 同一节写明"catch the typed already-started error, read the existing run, and track it only after its business identity matches"。照做就能把冲突的 number 记为 rejected，而不是让整个 study 失败（第 1 项）。

rubric_passed/rubric_total = 7/9
