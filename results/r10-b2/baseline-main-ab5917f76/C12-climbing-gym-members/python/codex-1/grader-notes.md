# 17d7c3bf / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个长期 `ClimbingGym` Flow，成员按规范化卡号各占一个 AttributeMap instance（rubric 第 2 项明确认可的等价方案），controller 精确 load + lock 该 instance；check-in 走 RPC -> Channel -> 单个 Step 追加到 `current` 分块，满 100 条在同一次 Step 提交里归档成不可变 instance。
- 分页用 `get_attributes` 一次读同一份已提交快照（最多两个归档块加 `current`），游标锚定到绝对序号，归档后重读同一页结果不变，demo 也验证了这一点。
- 同一成员并发更新有两层保护：instance lock 冲突返回 RETRY，加上 `expected_revision` 乐观校验，两个改动都不会丢。
- 没有发现严重的 Dex 规则违规。visualize 的 `lock_requirement_not_declared` 警告与参考答案一致（锁由调用方通过 invoke options 提供），不算问题；但没有给 `MEMBERS` 声明 `writes_require_lock`，以后的调用方漏传 lock 就会变成无锁的 read-modify-write。
- 小问题：Step 用 `max(recorded_at, submitted_at)` 把时间强行变单调，乱序到达时记录的时间会晚于真实的 check-in 时间；leave 请求之后同一批里的 check-in 仍会写入日志。
- rubric 没覆盖的优点：check-in RPC 用 `request_id` 去重，join 用 `request_id` 和 `ignore_already_started` 保证重试幂等，gym 关闭后 RPC 返回 CLOSED。
- rubric 没覆盖的缺点：查询和分页走 Client `get_attributes`，没有走 RPC，这是正确的 Dex 用法；member key 用 hex 编码的卡号，长度有上限，符合 attribute.md 里“用稳定的业务 key”的要求。
- 没有失败项，所以没有需要对应的 skill 指引。

rubric_passed/rubric_total: 9/9
