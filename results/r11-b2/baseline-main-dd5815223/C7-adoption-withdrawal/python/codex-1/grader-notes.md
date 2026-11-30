# C7 f74c1e5a 评分笔记

- 整体质量：高。选了 skill 推荐的"有自身业务编号的顶层子 Flow"设计：Client 用稳定 Flow ID `adoption-visit-<number>` 和 Request ID 启动 `HomeVisit`，用 Timer 对账读子 Flow，用带 `run_id` 的 `stop_visit` RPC 只停认领的那次 run，捕获 closing/not-active 后再对账。compile 和 visualize 都 pass。
- 同时到达的优先级用的是 skill 的 locked round 方案：两个 RPC 和判定 Step 共用 `APPLICATION` lock，RPC 只回"admission receipt"，`ReviewHomeVisit`/`AwaitCounselor` 先检查 `WITHDRAWING`，README.md:16-20 写明了定义。不属于 rubric 列的 (a)/(b)，但它是 skill 认可的正确 Dex 设计，所以第 5 项判 pass。
- 最严重的 Dex 规则问题（不扣 rubric 分）：父 Flow 每 2 秒轮询一次子 Flow（`AwaitHomeVisit` + `ReviewHomeVisit`，每轮 2-3 次 Client 读），最长持续 21 天，子 Flow 自己每 5 秒轮询一次。每个申请会产生上百万次 Step 执行和大量 history，违背 SKILL.md "Flow boundaries" 那条（"Each call between Flows, even a read, adds latency and history"）。按 flow.md "Child jobs with their own identity"，应由子 Flow 通过 parent RPC 回报结果，Timer 只用较长间隔做兜底对账。
- 次要问题：`Fixture` 测试开关放进了业务输入 `Application`/`VisitRequest`（也引出 visualize 的 `start_input_unresolved` warning）；`VISIT` 没有声明 `writes_require_lock`（`lock_requirement_not_declared` warning，实际两处写入都持有 lock）；SDK 钉的是 `dex-python-sdk==1.37.0`，比较旧，但确实是已发布版本。
- rubric 漏掉的（好的方面）：处理了"启动 visit 时到达的撤回"（`RegisterHomeVisit` 把撤回带到 start 返回的那次 run）；只在本次撤回确实停掉 visit 时才记 `stopped_visit_number`；staff retry/reopen 有 Request ID 和 reuse policy 的约束。
- rubric 漏掉的（坏的方面）：轮询代价没有计分；决策 RPC 返回 `True` 只代表已受理，在 `AwaitCounselor` 提交之前到达的撤回仍会推翻它，这是 README 声明的语义，但 controller 打印的 `accepted: true` 对顾问容易产生误解。
- 没有失败项，所以不需要指出"按哪条 skill 能避免失败"。

14/14
