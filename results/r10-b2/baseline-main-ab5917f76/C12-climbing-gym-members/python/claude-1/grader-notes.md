# 5b36ab3f / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期 `GymFlow`（Flow ID `gym-<id>`，无 timeout），关闭时通过 `close_gym` RPC + `CLOSE` Channel 让唯一的写 Step 排空 check-in 后 `force_complete_if_channels_empty`，整体关闭。compile 与 visualize 均 pass（1 个 `lock_requirement_not_declared` warning）。
- 会员目录选了 rubric 认可的等价方案：每个规范化卡号一个 `MEMBERS` instance，controller 用 `member_options` 精确 lock+load 该 instance，无扫描；`update_member` 只改传入字段，锁冲突时 controller 退避重试 20 次再返回 `busy`。
- check-in 日志采用 skills `patterns.md` 推荐的 "RPC 发布到 Channel、由一个写 Step 追加" 变体：`NEXT_SEQ` + `current` chunk，满 100 条在同一 Step 提交内归档为补零序号的不可变 instance。分页游标是绝对序号 `before`，较旧的页稳定。
- 最严重的 Dex 规则问题：无严重违规。轻微问题：`members` 写入只靠调用方传入的 per-call lock（cooperative），RPC 本身不强制、也没声明 `writes_require_lock`，visualize 已给出 warning；参考答案同样依赖调用方加锁，所以不扣分。
- rubric 未覆盖的点（不利）：30 万个很小的会员记录各占一个 instance，skills `attribute.md` 建议 "per-instance overhead 占主导时把小记录合并为 bounded chunks"，hash 分区方案更合适；日志无保留上限（skills 要求长期 Flow 限制总量），README 已说明假设，rubric 把容量列为不评分。
- rubric 未覆盖的点（不利）：标识符 `normalize_card` 违反 Dex 仓库禁用 `normalize` 命名的约定；`record_check_in` 对非法卡号直接抛 `ValueError` 而不是返回业务结果。
- rubric 未覆盖的点（有利）：check-in 不加锁，多个前台不会互相冲突；`open_gym` 用稳定 request ID + ignore_already_started 实现幂等；Flow 不读时钟，时间由 controller 注入；附带 stress.py 验证并发和分页稳定性。
- 查找和分页用 Client `get_attributes` 读指定 instance，而不是 RPC，加载保证相同，按等价机制判 pass。
- 若遵循 skills `attribute.md` 的 "Group very small records into bounded chunks" 和 `patterns.md` 的 Hash-partitioned AttributeMap，会得到更省 instance 的目录布局；遵循 sequentially chunked 一节的保留上限规则可限定日志总量。

9/9
