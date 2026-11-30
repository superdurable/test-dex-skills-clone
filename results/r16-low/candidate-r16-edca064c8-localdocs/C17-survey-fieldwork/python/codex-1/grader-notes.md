# fbe5cb33 / C17-survey-fieldwork 评分说明

- 整体质量高：fieldwork 是独立的顶层 Flow，Flow ID 只由 fieldwork number 派生。study 用稳定的 Request ID 启动它；遇到 already-started 时，按持久化的 `FIELDWORK_REQUEST` 比对后才认领，不一致就记为 not admitted。quick 和 full 两种关闭规则、停止 fieldwork、报告内容都正确，live 验证日志（`.verification/results.log`）覆盖了冲突、quick 停止、截止时间和 500 个 panel 的场景。
- 客观检查：compile 记为 fail，原因只是 harness 导入了 `.verification/install-env/lib/python3.14/...` 里的副本（venv 是 3.13）。顶层 `market_research/` 的 visualize 通过，只有 `registration_lock_unresolved` 警告，来自 `on_execute_failure_proceed_to` 的链式调用。
- 最严重的 Dex 规则问题：轮询间隔默认 2 秒（`controller.py:94`），用的是 WaitFor Timer 形态。fieldwork 要跑几天到几周，每个 fieldwork 每 2 秒就多一条 Step 历史，study 的 `ReconcileStudy` 每轮还要对最多 500 个 run 各发两次 Client 调用。`polling-and-timers.md` 说 Timer 形态适合长间隔，几秒或更短的间隔用 heartbeat 形态。参考答案用的是 6 小时的 Timer。rubric 不考这一点。
- 次要问题：`FieldworkJobs.client` 是在构造之后才赋值的（`controller.py:76`），属于构造后注入。skill 的要求是把 Client provider 传进 Flow 构造函数（`control-structures.md:240`）。实际效果和 provider 一样，所以第 6 项仍判通过。
- 次要问题：panel 报告失败时，fieldwork Flow 以 failed outcome 正常完成，而不是让 Flow 失败。按 Dex 状态查询会看到 completed，业务结果仍然记录了失败。第 2 项的失败条件里没有这种情况，判通过。
- 次要问题：默认 fieldwork number 是 `FW-<study>-<panel>`，没有长度前缀，不同 study 和 panel 的组合可能撞号。撞号时会被身份检查判为 not admitted，不会认错 run。
- rubric 没覆盖的优点：timeout handler 会顺带调用 panel stop（推荐项）；在 start 之前到达的 stop 也能生效；用 exact-run RPC 读取已关闭的那个 run，所以团队重试产生新 run 时，study 不会读错。
- rubric 没覆盖的风险：2 秒轮询带来的历史增长和 Client 调用量，见上面第三条。
- 避免这些问题对应的 skill 指引：`polling-and-timers.md` 的形态选择表（长间隔用 Timer，短间隔用 heartbeat），以及 Python/TS 参考里"把 Client provider 传进 Flow 构造函数"的规则。

9/9
