整体质量：代码工整，编译和 visualize 都通过。HTTP 客户端校验严谨，并且把 AbortSignal 一路传到 fetch（services.ts:102），失败的 lookup 和被撤回的 rostering 请求在日志中都记为 aborted_by_client。dispatch 的 reference 稳定，所以没有重复派遣。
最严重的 Dex 规则问题：两处核心并行都在一个 Execute 里用 firstResponses 做进程内竞速（ambulance-dispatch.ts:98 和 :166），没有用 GoToMany + sibling cancel，也没有用 Join forBranches(2) + sibling cancel。
- 进程内竞速的后果一：Step 一旦重试，会重新打开全部三个按分钟计费的 lookup，或重新向五个站点请求 crew。
- 后果二：单个 provider 的放弃只是进程内循环，不是独立分支的 ExecuteFailure 路由。
- 后果三："前两个"按进程内到达顺序决定，而不是按 Dex 提交的分支结果。
因此第 1、2、4、5 项不通过。第 3、6 项靠单 Execute 天然满足（只写赢家；晚到的结果在进程内丢弃），按"不同机制、同样保证"给通过。
rubric 遗漏（扣分方面）：所有 provider 都失败、站点不足两个、dispatch 未确认时，都会 forceFail 整个 run（RecordIncidentFailure、FinalizeDispatch），不计分。DispatchCrew 用 Channel forN(2) 汇合两个派遣结果，设计正确。
rubric 遗漏（加分方面）：startFlow 用了 requestId 和 ignoreAlreadyStarted，Flow ID 对 incident number 做了 hash，用 GET /stations/nearest 取站点，没有硬编码。
时间预算：lookup 的 565s 恰好覆盖 3×185s 的进程内重试，余量很小；station 的 315s 覆盖 305s 的调用。
本可避免失败的 skill 指引：
- references/core/patterns/parallel.md:106：分支各有外部效果，或需要各自的重试、失败路由或持久结果时，用 Step 竞速（GoToMany + sibling cancel 或 Join）。进程内并发只适合可重复、共用一个恢复边界的操作。
- 同一文件 :59-91 的 "Partial join and reset"：每个分支是独立的 Step 执行，取消式 join 处理取消信号。
rubric_passed/rubric_total = 6/10
