# 3d5036fe / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个 `GymFlow`（`gym-<gymId>`），成员目录用“每个成员一个 AttributeMap instance”（`member_key` = 规范化卡号的 urlsafe base64），controller 在调用时按确切 instance 加锁并加载，lookup 只读这一个 instance，不扫描。compile 和 visualize 都通过。
- 并发：不同成员锁不同 instance，互不阻塞；同一成员靠 instance 锁冲突（BUSY）加 `expected_revision`（STALE）双重保护，demo 演示了重读后重试，两次修改都保留。
- 签到日志：check-in RPC 以 transactional 方式发布到 Channel，由单一 Step `RecordCheckIns` 写 `active` 尾块，满 100 条在同一 commit 归档为不可变块。这正是 skill patterns.md 推荐的“频繁并发追加走 Channel + 单写 Step”，比 rubric 参考的每个 RPC 锁 `current` 更合适。
- 分页用 client `get_attributes` 读指定 chunk instance，而不是读页 RPC；游标是绝对序号并锚定到 `LOG_COUNT` 快照，一页最多读 2 个归档块加尾块，旧页稳定。机制不同但保证相同，判为通过。
- 最严重的问题（不算违规，未扣分）：成员写锁只靠 controller 在调用时提供，Attribute 定义没有声明锁要求，visualize 报 `lock_requirement_not_declared`。按 skill 的说法锁是协作式的，漏传锁的调用者会做无锁的读改写；README 已说明。
- 小的业务偏差：签到时间是 Step 执行时 `time.time_ns()` 取的记录时间，不是前台签到的时间，队列积压时会偏晚（README 已说明）。按 skill step.md 的建议，时间应由前台在 RPC 输入里提供。
- rubric 没覆盖到的好处：check-in 用 request_id 去重；close 与 check-in 共用一个 FIFO，关闭前已接受的签到会先处理完再结束；关闭后成员目录和日志仍可读。
- rubric 没覆盖到的问题：日志总量没有上限（只把 `maxFlowStateBytes` 调到 8 GiB）。skill 建议给长期运行的 Flow 设上限，但 rubric 明确这一项不计分。
- 另外，`RecordCheckIns` 每处理一批都会新增一次 Step 执行；签到量到数百万时 history 会很长，没有压测。
- rubric_passed/rubric_total: 9/9
