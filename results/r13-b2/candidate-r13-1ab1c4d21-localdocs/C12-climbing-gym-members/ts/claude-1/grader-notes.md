# d4a65f8d / C12-climbing-gym-members 评分说明

- 整体：能编译，成员目录和签到日志的核心机制是对的。每个成员一个 AttributeMap instance，按 instance lock/load，冲突时带同一个 request ID 重试；日志分 100 条一个 chunk，用 segCount 锁串行追加，cursor 是绝对序号，旧页稳定。但 `dexcli visualize` 在 GymFlow 上报 4 个 `dynamic_class` error（`src/flows.ts:151,160,187,192`），因为 Step 里调用了 `this.clientProvider()`。
- 最严重的 Dex 规则问题：没有理由地拆成很多 Flow。一个 gym 拆成 GymFlow、16 个 MemberShardFlow 和若干 LogSegmentFlow（每个 5000 条）。这些部分 owner 和生命周期都相同，按 `references/core/flow.md` 的 "Find the Flow boundary"，应该放在同一个 Flow 的 AttributeMap 里。拆分带来的后果是：segment 1 及以后由 controller 的 `ensureSegment`（`src/controller.ts:188`）一个个启动，签到和 close 同时发生时，可能在 CloseGym 之后又启动一个不受 gym 管理的 segment。因此 item 1 不通过。
- item 3 不通过：canonicalize 只在 controller 里做，RPC（`registerMember`/`updateMember`）直接用输入里的卡号。从 Dex Web 或 dexcli 直接调用 RPC 时，同一个人会被写成两个成员。
- rubric 漏掉的地方（坏）：成员按 shard 拆成多个 Flow，加上日志每 5000 条一个 Flow，让 close 必须逐个调用 `stopFlow` CANCEL（`src/flows.ts:200-203`）。`isGone` 靠 `constructor.name` 字符串判断错误类型，很脆弱。`checkIn` 在进程内用 Promise 队列串行，这一点 rubric 没有覆盖。
- rubric 漏掉的地方（好）：updateMember 只合并 patch 里的字段，同一成员的并发修改不会丢；OpenGym 的 request ID 带上 gym 的 runId，重新加入的 gym 也能区分开。
- 能避免失败的 skill 指引：
  - `flow.md` 的 Flow boundary 判断表：同 owner、同生命周期就用 AttributeMap，不要新建 Flow。按这条做就不会有 item 1 的问题。
  - `typescript.md`："pass a Client provider ... to the Flow constructor"，并且只在 Flow 的 Step/RPC 方法里调用。按这条做可以避免 visualize 的 `dynamic_class` 报错。
  - 参考答案和 pattern 示例都在 RPC 里调用 canonicalize 函数。照着做 item 3 就能通过。

rubric_passed/rubric_total: 7/9
