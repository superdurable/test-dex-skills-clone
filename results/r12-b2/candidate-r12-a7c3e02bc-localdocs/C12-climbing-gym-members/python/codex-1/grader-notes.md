# 189ffb8c / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个 `GymFlow`（Flow ID 由 gym ID 派生，无 timeout），用 departure Channel + `graceful_complete` 整体关闭；成员目录用“每个成员一个 AttributeMap instance”这一 rubric 认可的等价方案，invoke 时只 load 并 lock 该 instance；check-in 日志是 head + `tail` + 不可变 `page-<n>` 分块。
- 同一成员并发：锁冲突抛 `RpcLockConflictError`，另有 `expected_revision` 乐观校验，两种情况都让调用方重试，不会丢改动。
- 分页没有用读 RPC，而是 client `get_attributes` 读精确的 chunk instance（同一份 committed state）；游标是绝对 sequence，append-only 加分块封存，所以重读稳定。这与 rubric 要求的保证相同，判通过。
- 最严重的 Dex 规则问题（轻微）：`record_check_in` 读改写 `tail` instance 时只 load 不 lock，靠所有写者都持有 `LOG_HEAD` 锁来串行化。结果正确，但偏离了 SDK 文档“read-modify-write 要同时 load 和 lock 同一 instance”的写法。
- visualize 报 `lock_requirement_not_declared` warning：成员写入的锁是在 controller 的 invoke options 里给的，pin 的 SDK 1.45.17 和 skills 里都没有 `writes_require_lock`，所以不扣分。但一旦有调用方不带 lock 选项，`register_member`/`update_member` 就会无锁读改写。
- check-in 时间由 RPC 里的 `datetime.now()` 生成。Dex 不 replay，handler 读时钟可以；这条 RPC 声明了 `lock_attributes`，同一 request ID 重试会返回记录下来的回复，不会重复追加。
- rubric 没覆盖的优点：check-in 带稳定的 request ID 和指数退避重试；open 用了 request ID 加 ignore_already_started；README 写了容量（把 `maxFlowStateBytes` 调到 4 GiB），这项不计分。
- rubric 没覆盖的不足：成员写入的锁只靠 controller 自觉加，Flow 端没有声明；标识符 `normalize_card` 违反仓库命名规则（不属于 Dex skill 规则，不扣分）。
- 没有失败项，不需要指出哪条 skill 指导能避免失败；照 python primitives 里“read-modify-write 同时 load 和 lock”的规则写，就能消除上面 `tail` 的偏差。

9/9
