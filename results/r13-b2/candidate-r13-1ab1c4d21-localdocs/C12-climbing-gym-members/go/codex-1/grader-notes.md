# 7b320008 / C12-climbing-gym-members 评分笔记

- 整体质量高：一个 gym 一个 `GymFlow`（Flow ID `gym-<gymID>`），Join 用 StartFlow + RequestID + IgnoreError，Leave 用 `GracefulCompleteFlow`，Step 在 `GracefulCompletionRequested` 上等待并删掉 `gym-session` 标记，整体作为一个单元关闭。
- 会员目录选择了 rubric 认可的"每会员一个 AttributeMap instance"方案（key 是规范化卡号的 base64），controller 按确切 instance 加载和加锁，lookup 用 `GetAttributes` 只读那一个 instance，没有扫描；item 5 按不适用通过。
- `normalizeCard` 在 controller 与 RPC 中共用；`UpdateMember` 只应用 patch 字段，锁冲突的一方重试后不会丢改动，CLI 把 `RPCLockConflictError` 报成"try again"。
- 签到日志：`check-in-head` + `tail` instance，满 100 条在同一 RPC 内封存为不可变的 `page-N`；分页 cursor 固定绝对序号上界，旧页稳定，最多读两个 chunk 加 tail，走 client 快照读而不是 RPC，保证相同，按评分规则 2 通过。
- 最严重的 Dex 规则问题（轻微）：`RegisterMember`/`UpdateMember` 在 RPC 定义上没有声明锁要求（`dex.WritesRequireAttributeLock`），锁只在 controller 的调用参数里给出；绕过 controller 的调用方会做无锁的 read-modify-write。`dexcli visualize` 对 `members`、`check-in-head`、`check-in-chunks` 给出 3 个 `lock_requirement_not_declared` 警告，代码没有处理。签到写 tail 时靠 `logHead` 锁串行化，实际没有竞争。
- `RecordCheckIn` 在 RPC 里读 `time.Now()`；skill 允许把 RPC 的处理器时钟当作 admission 时间，并且配合 RequestID 去重，可以接受。
- 函数名 `normalizeCard` 用了 `normalize`，这只违反 Dex 仓库自己的命名规则，不是应用层规则，不扣分。
- rubric 没覆盖到的好处：cursor 带 enrollment 标识，重新加入后旧 cursor 失效；`dex-config.yaml` 把 `maxFlowStateBytes` 提高到 4 GiB 应对容量（不计分）；输入长度有上限。
- rubric 没覆盖到的不足：lookup 和分页没走 RPC，是 client 读，等价但和 rubric 字面不同；没有处理 visualize 的锁警告。
- 可避免的问题：按 `references/core/testing.md` 和 `verification-handoff.md` 中"Declared lock requirements"一节声明写入的锁要求，可以消除上述警告和潜在的无锁调用路径。
- rubric_passed/rubric_total: 9/9
