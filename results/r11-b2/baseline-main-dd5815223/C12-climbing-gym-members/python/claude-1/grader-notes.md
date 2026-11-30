# b5ad826e / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期 `GymFlow`（Flow ID `gym-<id>`），会员用 SHA-256 截断 mod 4096 的 hash-partitioned AttributeMap，签到用 `current` + 定宽 token 的 sequentially chunked AttributeMap，controller 按 partition/chunk 精确 lock 和 load，compile 与 visualize 均通过。
- 并发：会员写入只锁目标 partition 实例，lock conflict 有界重试后回 `retry`；`update_member` 只合并提供的字段，同一会员两次并发更新都不丢。签到用单例 `LOG_STATE` 作为协调锁覆盖所有 `CHECKINS` 写入者，符合 attribute.md 的 singleton coordination lock 写法，与参考答案锁 `current` 等价。
- 最严重的问题（不影响 rubric）：`check_in` RPC 在未传 `at` 时用 `datetime.now()` 读 wall clock（gym_flow.py:224），demo 和 CLI 都不传时间，签到时间由 handler 每次尝试时现取；更稳妥的是由前台在输入中给出时间（参考答案做法）。
- 次要问题：`close_gym` 写 `CLOSED` 时不持有会员 partition 锁，并发中的 register/update 可能在关闭后仍提交（Flow 随后完成，影响很小）；成员 RPC 依赖调用方传入动态锁，RPC 自身不声明，visualize 报 `lock_requirement_not_declared` 警告（与参考设计一致）。
- rubric 未覆盖：日志没有按 patterns.md 的 "For a long-lived Flow, also bound the total" 做保留上限或外部归档（README 承认，rubric 明确不计分）；`IdReusePolicy.DISALLOW` 加稳定 request ID 让重复 open 幂等、离开的 gym ID 不可复用，处理得好；lazy archive 保证最新页不为空，也是好的细节。
- 若遵循 step.md 关于避免 wall clock、用确定性输入的指导，可避免 `datetime.now()` 问题；遵循 patterns.md 的 bound-the-total 指导可补足日志容量上限。

rubric_passed/rubric_total: 9/9
