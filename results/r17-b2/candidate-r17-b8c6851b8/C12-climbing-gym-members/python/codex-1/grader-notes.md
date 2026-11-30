# C12 f1f7516b 评分笔记

- 总体质量高：每个 gym 一个 `GymFlow` run（`gym-<gymId>`，无 Flow timeout，`OperateGym` 等待 `graceful_completion_requested`，`close_gym` 用 `GRACEFUL_COMPLETE` 整体关闭）；compile 与 visualize 均 pass。
- 会员目录采用 rubric 允许的等价方案：每个会员一个 `MEMBERS` instance，名字是规范化卡号的 sha256；写入时 controller 只锁并加载该 instance，查找用 `AsyncClient.get_attributes(MEMBERS.instance(key))` 只读一个 instance，不扫描、不加载整个目录。
- `update_member` 在锁内只合并非 None 字段，同一会员的并发修改不会丢；锁冲突以 `RpcLockConflictError` 交给前台重试。
- 签到日志：`LOG_HEAD` + `current` chunk，满 100 条在同一 RPC 内封存为不可变 instance；分页用绝对序号游标，首页也返回可重读的游标，翻页稳定。
- 最严重的 Dex 规则问题（轻微）：会员写锁只靠每次调用的 lock override，`MEMBERS` 没有静态锁要求（visualize 有 `lock_requirement_not_declared` 警告）；不经 controller 的调用可能做无锁 read-modify-write。参考答案也是同样设计，不扣分。
- 其他小问题：`register_member`/`update_member` 不重试锁冲突、默认不带 request ID；`_require_open` 与后续读取分两次调用，存在无害的时间窗；`record_check_in` 读 Worker 时钟（skill 允许 RPC 用 handler 时钟，并用上一时间戳做单调下界）。
- rubric 未覆盖的优点：`run_id` 固定的 `GymRun`，旧游标和请求不会落到重开后的新 run；`dex-server.yaml` 把 `maxFlowStateBytes` 提到 4 GiB 并在 README 说明容量（不计分）。
- rubric 未覆盖的缺点：查找和分页不经 RPC 而用 Client 读，属于等价机制，按评分规则 2 通过。
- 无失败项，不需要额外 skill 指引；若要补强，可按 `dex-app-builder/references/python/error-handling.md` 对 `RpcLockConflictError` 做有界重试。

9/9
