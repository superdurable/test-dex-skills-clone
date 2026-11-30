- 总体：设计完整且自洽，编译和 `dexcli visualize` 均通过。走的是“账户 Flow 单个 serve Step + 顶层 `TranslationJobFlow`”路线，而不是参考答案的 25 个 worker Step + SubFlow；按 rubric 的等价规则逐项核对，业务行为和持久性保证都满足。
- 25 并发：`ServeVendorAccount` 在 `account-state` 锁下维护 running 集合，只在 Open 时补满 25 个（`src/account.rs:256-264`）；槽位由翻译 Flow 的 `ReleaseTranslationSlot` RPC 释放，被 operator 停掉的翻译由 2 分钟 reconcile Timer 回收。这与 skill `flow.md`「Child jobs with their own identity」的 direct-record 变体一致。
- 关闭 intake：close RPC 与 admit RPC 同锁；不再启动新翻译；运行中的跑完后，等待中的文档逐个交给新的 submission Flow（`<sub>-reoffer-<run_id>`），然后结束 run。重开时提交 Step 先 `AllowIfNotRunning` 启动账户再调 RPC，文档始终留在 submission 里，不会丢。
- 最严重的 Dex 规则问题（rubric 没扣分）：等待队列是一个最多 500 条 `DocumentRequest` 的单个 Attribute `Vec`（`src/account.rs:47-52`），每次 admit、release、serve 都整体重写（约 100KB 级）。skill「Long-lived parent」要求队列用 Channel、admission 检查 Channel size；`attribute.md` / `data-handling.md` 也说不要整体重写的大数组值。它没有计数漂移的问题，但写放大和 blob 开销都不必要。
- 其他 rubric 没覆盖的问题：
  - serve Step 持锁的 Execute 里最多串行调用 25 次 `start_flow` 和 25 次 `describe_flow`，这期间 admit 和 release RPC 都会因 `RpcLockConflict` 重试。
  - operator retry 复用同一个翻译 Flow ID（`attempt+1`，`AllowIfPreviousFailed`），违反 `flow.md`「Give each business attempt its own child Flow ID」。不过 prompt 要求按同一个翻译编号重试，所以这条可以辩护。
  - 提交侧用无上限的 Timer GoTo 循环做重试，没按 skill「Back pressure」返回 error 走 retry policy。`patterns.md` Loop 规则说要给循环设上限。
  - `ReportToAccount` 没有 `report:<id>` 形式的 Request ID（release 是幂等的，影响不大）。
  - DESIGN.md 说 vendor job 存成了 heartbeat checkpoint，但代码里没这么做（实际靠 Step input 保留）。
  - 模块和类型名用了 `runtime` / `Runtime`。
- 做得好的地方：轮询 vendor 按 skill Polling 模式写成单个 Execute 内的 sleep 加 heartbeat 循环；所有 Attribute 和 Channel 都声明了；admit 按 work_key 去重；vendor 幂等键来自文档而不是复用的 Flow ID。
- 可以避免上述问题的 skill 指导：`patterns.md`「Long-lived parent」（Channel 队列、size 检查）、「Back pressure」（refusal 返回 error 走 retry policy）、`attribute.md`「bounded AttributeMap layouts」。

rubric_passed/rubric_total = 9/9
