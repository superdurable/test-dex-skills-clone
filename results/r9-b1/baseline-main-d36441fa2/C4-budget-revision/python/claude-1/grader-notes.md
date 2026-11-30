# 1b81058a / C4-budget-revision 评分说明

- 整体质量高：Flow 结构与 critical-section pattern 一致。`OpenRound` 只发布一次 token 并 fan-out 出 `CheckApproval`；`EnterApplying` 用 `TOKEN.for_one()` 交接；open、compute、save 拆成三个 Step，各自 2 次重试，并各自有 `ReleaseAfter*` 失败路由归还 token。obsolete 时在 compute 的同一个 Execute 里记 WITHDRAWN、归还 token 并 `dead_end()`。`CollectReport` 用 `DONE.for_n(N)` 汇合，报告既是 completion output，也写进 Attribute。
- 最严重的 Dex 规则问题：controller 的 Flow ID 默认是随机 `round-{uuid}`（`controller.py:47`），demo 也用它。Request ID 由这个随机 ID 派生，所以不传 round_id 时，重试启动会开出第二个 round，违反 skill「Start identity: Derive the Flow ID from the business operation」。按这条规则应改用季度和地区之类的业务键。
- 客观结果：compile 记为 fail（"import failed: flow"）。从代码看，`flow.py` 用了相对导入 `from .services`，harness 很可能把它当顶层模块导入才失败；`dexcli visualize` 通过，README 也说已在 `dexcli dev` 上跑过 demo。缺 `pyproject.toml`/`requirements.txt`，也没有 `budget_round/__init__.py`，这是交付上的瑕疵。
- rubric 没覆盖的优点：start_at 取在拿到 token 之后（比参考取在 compute 开始更贴近「开始应用」）；审批不通过记 REJECTED，审批重试耗尽有 `RecordCheckFailed` 路由，汇合计数依然正确；有 Request ID + `IdReusePolicy.DISALLOW` + `ignore_already_started`。
- rubric 没覆盖的缺点：`OpenRound` 对重复或空的 department 名直接 `raise ValueError`，在默认重试下会一直重试，而不是走一个明确的失败或拒绝路径；`services.py` 的 `abandon` 没有被调用；有一个 `unused_resource` 告警（`outcomes` AttributeMap 只经 `_finish` 间接写入）。
- 第 7 项：start 时间在 handoff 的 Execute 里取，不在 compute Step 里取，但两者都是「进入 section 的时刻」，保证相同，判 pass。
- 避免失败的 skill 指引：dex-app-builder SKILL.md「Start identity」和「Start first」两条（Flow ID 从业务操作派生，Request ID 从完整的逻辑启动请求派生）。

rubric_passed/rubric_total: 13/14
