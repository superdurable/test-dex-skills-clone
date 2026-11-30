# C12 评分笔记（run 36b4fb5e）

- 整体质量高：每个 gym 一个长期 Flow（`gym-<id>`，无 timeout），`leave_gym` RPC 发哨兵消息、Step 排空日志后 `graceful_complete`，整体关闭；编译和 `dexcli visualize` 都通过，demo 覆盖并发、冲突重试、分页稳定性和关闭。
- 会员目录用"每个会员一个 AttributeMap instance"（rubric 认可的等价方案），controller 通过 `RPCInvokeOptions` 只 load + lock 该 instance；另加 `expected_revision` 乐观并发，防止跨请求的丢失更新，超出 rubric 要求。
- 签到日志没有在 RPC 里直接追加，而是 RPC 在 `ACCEPTED` 锁下分配序号并发到 Channel，由单写者 Step 追加到 `current` 并在满 100 条时归档为不可变 chunk；这是正确的 Dex 设计，持久性与去重保证等同参考答案，按替代机制给分。
- 分页不是 RPC，而是 client `get_attributes` 读取最多 3 个确切 chunk instance，以绝对序号做游标；页面可跨两个 chunk，但对已记录序号是稳定的，符合 rubric。
- 最严重的 Dex 规则问题（不扣分）：`members` 的写入只靠调用方在 invoke options 里加锁，没有声明 lock requirement，`dexcli visualize` 报 `lock_requirement_not_declared` 警告；参考答案同样如此，属可选项。
- 次要风险：签到突发时 Channel 积压可能触及 Server 的 per-Channel 消息上限（`core/server.md` 提到）；签到成功后日志写入是异步的，controller 已用 `wait_for_check_in` 说明这一点。
- 代码命名 `normalize_card` 违反 Dex 仓库的命名规则，但那是仓库规则，不是应用规则，不计分。
- rubric 未覆盖的优点：重复 request ID 的签到返回同一回执；关闭时在锁下设置 `CLOSING`，保证哨兵之后没有新签到被接受、所有已接受签到都写入日志。
- 若遵循 `references/core/testing.md` 关于 visualize 声明锁要求的建议，可消除该警告。

9/9
