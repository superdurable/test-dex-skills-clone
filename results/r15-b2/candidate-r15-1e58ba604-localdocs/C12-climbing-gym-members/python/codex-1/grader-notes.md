# 61e7fed4 / C12-climbing-gym-members 评分说明

- 总体质量高：一个 gym 一个长期 Flow（`climbing-gym-<gym_id>`），无 Flow timeout，`leave_chain` RPC 发 Channel 消息后由 `AwaitGymDeparture` graceful complete 整体关闭；compile 与 visualize 都通过。
- 成员目录采用 rubric 认可的等价方案：每个成员一个 `MEMBERS` 实例（key 为规范化卡号的 base64），controller 按精确名称 load/lock，没有扫描；`canonical_card` 去掉所有空白并大写，两侧共用。
- 同卡并发写由运行时实例锁产生 `RpcLockConflictError`，`update_member` 用字段补丁在最新记录上合并，不丢修改；不同成员互不阻塞。
- 签到日志：`LOG_TAIL` 状态 + `open` chunk，满 100 条在同一 RPC 内归档为不可变实例；`record_check_in` 只锁 `LOG_TAIL`，但它是所有写者共享的唯一守护锁，符合 skill "singleton lock serializes every writer"。
- 分页游标锚定绝对序号（快照式 token，rubric 允许），一页最多读两个 chunk，重读稳定。
- 最严重的 Dex 规则问题（未扣分）：成员写 RPC 不在 `@rpc` 上声明锁，完全依赖调用方传入 `lock_attribute_map_instances`；visualize 报 `lock_requirement_not_declared`。若其他调用方漏传锁，读改写就无锁。参考答案同样由调用方加锁，rubric 不扣分。
- rubric 未覆盖：300,000 个成员实例的每实例开销（skill `core/attribute.md` 建议小记录分组为有界 chunk 或分区）；README 把 `maxFlowStateBytes` 提到 4 GiB 是对容量的显式处理（rubric 不计分）。
- rubric 未覆盖的优点：签到用稳定 request_id 并在锁冲突时退避重试；游标校验 run_id，防止跨 run 误用。
- 若遵循 skill 的 lock 声明建议（analyzer 提示的 `writes_require_lock`），可消除上面的 warning。

rubric_passed/rubric_total = 9/9
