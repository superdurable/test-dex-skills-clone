# e029cd4f / C10-visa-filing 评分说明

- 整体质量高：采用 Polling with WaitFor Timer 形态（`CheckSecurityStatus` 等 30 分钟 Timer 后在 Execute 里做一次 lookup，`RecordCheckStatus` 在 `OUTCOME` lock 下提交变化），3 天看门狗 `WatchCheckDeadline` 与轮询一起由 `go_to_many` 启动，14 天 Flow timeout 用 `handle_timeout`，live status 用 `REVISION` Attribute + `wait_for_attribute_match`。`verify.py` 对本地 `dexcli dev` 覆盖了 happy、refused、submission failed、overdue、两种 expiry 场景。
- 未发现严重的 Dex 规则违规。WaitFor 只用 Timer/Channel；共享 lock 只包住不调用外部系统的短提交 Step；RPC 不拿 lock；schema 完整。
- 次要问题 1：`WatchCheckDeadline.execute`（visa/visa_flow.py:213）只看 `OUTCOME` 是否为空，approved 后 `OUTCOME` 仍为空，防止误记 overdue 完全依赖 `with_canceling_steps(WatchCheckDeadline)`；参考答案用 check-finished Channel，更稳妥的做法是同时检查已提交的 `CHECK_STATUS` 是否为终态。
- 次要问题 2：`WithdrawAndNotify`（:263-264）不检查 case number 是否存在就调用 withdraw；按本设计 expiry 时 case number 必然已存在，所以不扣分，但 rubric 期望显式跳过。
- 次要问题 3：同步 Python 的 `lookup_status` 等调用没有 client timeout（fake 函数无此参数），只靠 2 分钟 Execute method timeout；按 rubric 推荐、不计分。
- 次要问题 4：`NotifyStaff`、`WithdrawAndNotify` 5 次失败后没有 ExecuteFailure 路由，Flow 会失败而不是留下业务状态；rubric 未覆盖。
- rubric 遗漏（正面）：查询失败经 `ContinueAfterLookupFailure` 继续轮询，避免 retry 预算终止检查；`start_flow` 用 `ignore_already_started` + `request_id`，重复 start 能安全 attach。
- rubric 遗漏（负面）：`IdReusePolicy.DISALLOW if hasattr(...)` 写法含糊；`heartbeat_timeout` 设在不发 heartbeat 的 Step 上，虽无害但多余。
- 可避免上述次要问题的 skill 指引：deadline watchdog 模式（按已提交结果而非仅取消来判断 check 是否仍在进行）、graceful timeout 模式（没有 case number 时跳过撤回）、外部调用设置 client timeout 的建议。

rubric_passed/rubric_total: 11/11
