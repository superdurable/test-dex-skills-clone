# C8-parking-revenue-sync / 789e10ff 评分笔记

- 整体质量：高。编译和 `dexcli visualize` 都通过，0 warning。用一个 Flow 实现，`AwaitOccurrence` 的 Timer 锚定在 `due` 上，和 commands Channel 做 AnyOf 竞争；Timer 触发后用 `goToMany(BookExport, AwaitOccurrence)` 同时开始导出和下一次等待，不会漂移。reference 由 `flowId:export:n` 组成，在 Execute 里稳定不变。重试策略是 3 次，总时长显式设为 22000s，失败后走 `ExecuteFailure.proceedTo(RecordFailure)`。完成条件用 issued/done 显式计数加 `gracefulComplete`。
- 与 reference 的机制差异（都判为等价通过）：run-now 和 skip 合用一个 RPC 和一个带 kind 的 Channel；人工恢复不用 wait Step，改用加锁的 `resolveFailure` RPC。这个 RPC 先检查 `status === 'failed'`，再在同一次 commit 里改状态，并通过 `nextSteps` 回到 `BookExport` 或进入 `FinishAgreement`。这同样保证每个失败导出只接受一个决定，也不会留下多余的消息。
- 最严重的 Dex 规则问题：所有导出记录（最多 1000 条）放在一个不断增长的 `agreement-state` Attribute 里，每个 Step 和 RPC 都整体读写并抢同一把锁。这违反了 `core/attribute.md` 的规则："growing collection 用有界 AttributeMap 布局，不用一个不断增长的值"。README 承认了这一点，并用 1000 的上限兜底。单锁会让 operator RPC 遇到 `RpcLockConflictError`，controller 没有重试。
- 次要问题：`requestOccurrence` 的输入是标量 string，`resolveFailure` 的输出是 boolean，都没有给 codec，用的是默认 JSON。SDK 文档写明标量 wire kind 要显式 codec（`stringCodec`/`booleanCodec`），TS 到 TS 调用不受影响。`executeMethodTimeoutMs` 正好是 2h，耗时正好 2 小时的导出会在边界上超时。
- 另一个次要问题：最后一次 occurrence 被 Timer 触发时，如果同时到了一条 run-now 命令，RPC 已经返回成功，但这条消息不会再被消费。rubric 已把这种情况列为不评分的可接受行为。
- rubric 没覆盖到的优点：跳过的区间并入下一次导出的窗口（cursor 不前移）；窗口不可变，放在 Step input 里；controller 用 requestId 和 `IdReusePolicy.DISALLOW` 防止重复启动。
- rubric 没覆盖到的缺点：上面说的单个大 Attribute 加单锁的扩展性问题，rubric 第 9 项只要求计数加锁，没有检查集合布局。
- 能避免这些问题的 skill 指引：`core/attribute.md` 关于 growing collection 用 sequentially chunked 或 hash-partitioned AttributeMap 的规则；`typescript/primitives.md` 和 RPC 文档关于标量需要显式 codec 的说明；`typescript/error-handling.md` 关于 `RpcLockConflictError` 的有界重试。

rubric_passed/rubric_total = 12/12
