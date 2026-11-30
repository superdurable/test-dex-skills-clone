# C18 / 73652277 评分笔记

- 整体：Rust，编译和 `dexcli visualize` 均通过（3 条 info 级 `locked_method_uncertain_call`，实际只是构造 `Default` Step，无 I/O）。设计与参考完全不同：`VendorAccountFlow` 是永不结束的 Entity Flow，等待队列和活跃名额放在一个锁住的 Attribute（`VecDeque` + `Vec`）里，RPC 预留名额并同提交触发 `DispatchTranslation`；`TranslationFlow` 是以 translation number 为 ID 的顶层 Flow，带 generation、stop/retry RPC。25/500 上限、哈希路由、持久提交都正确。
- 最严重的 Dex 规则问题：关闭 intake 只是把状态改为 `Draining`/`Closed`（`account.rs:147-157`），账户 Flow 永远保持 Running，从不"shut down"；关闭时仍在等待的 ticket 停在 Attribute 里，只有下一个 offer 到来才会继续。skills `patterns.md` 的 Long-lived parent 要求关闭后由 graceful completion 让 Flow 结束、把排队请求退回提交方。
- 次要问题（rubric 未覆盖）：账户 Flow 全年不结束，每个活跃翻译还有 5s 一次的 `ReconcileTranslation` Timer 轮询（翻译可能持续数小时），加上每次 offer/release，历史在单个 Flow 中无限增长；skills 的 Channel/long-lived parent 形态加上运行结束可避免。
- 次要问题：`ensure_account` 用 `request_id = flow ID` 且默认复用策略（`IdReusePolicy::Default` = Disallow，`domain.rs:34-38`）。若账户 Flow 因故障或运维 terminate 而关闭，之后永远无法重启，该账户所有客户的提交会在重试耗尽后失败。skills `flow.md` 指出同一 Request ID 只会重放旧的 start。
- 次要问题：提交在账户满时以固定 2s Timer 无退避地轮询（`submission.rs:152-173`），满载时提交 Flow 的历史和 RPC 负载偏重；用 Step retry policy 指数退避更合适。
- rubric 漏掉的优点：translation 有 generation 防止过期 dispatch/stop 交叉，stop 会撤回 ticket，`NotifyAccount` 与 Reconcile 双路释放名额；controller 覆盖 stop/retry/close/查询。
- 若遵循 skills `patterns.md` Long-lived parent（Channel + `AnyOf(Requests.ForOne(), GracefulCompletionRequested())`，关闭后退回请求并完成 Flow，下一份文档以新 run 启动），第 4 项即可通过，也能消除历史无限增长和单 run 永久失效的风险。

rubric_passed/rubric_total: 8/9
