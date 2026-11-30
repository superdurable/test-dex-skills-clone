# fb394664 / C12-climbing-gym-members 评分说明

- 总体：目录设计扎实。每个会员一个 `members` AttributeMap instance，用规范化后的卡号命名，controller 只 lock 和 load 这一个 instance，`update_member` 只合并改动的字段，lock conflict 退避重试后报 `Busy`。签到日志用 `count` 加 100 条一个的 `chunks`，用 cursor 分页，旧页稳定。compile 通过。
- 最严重的 Dex 规则问题：为了容量，把日志拆成多个 `GymLogSegmentFlow` run，由调用方一步一步编排：`open_gym` 先 `start_flow`，再 `describe_flow`，再启动 segment 0（`gym/service.py:92-102`）；`check_in` 按需补启 segment；`close_gym` 逐个 stop segment，最后才 stop gym。进程中途退出会留下半开或半关的 gym。`close_gym` 和并发的 `check_in` 之间也有竞争，gym 关闭后还可能启动新的 segment run，变成孤儿。rubric 规定这种拆分第 1 项不通过。
- visualize 失败：`GymOpen` 和 `SegmentOpen` 缺少 `dex:group` 和 `dex:explanation`。README 也承认没加。
- 用一个永远等 `_NEVER` Channel 的 Step 让 Flow 保持运行。skill 的写法是只由 RPC 驱动的 Flow 用 `StepList.without_start_step(...)`。
- analyzer 警告 `lock_requirement_not_declared`：RPC 本身没有声明写锁，正确性全靠调用方传 lock 选项。参考答案也是这样，所以不扣分。
- rubric 没覆盖到的好处：check-in 的 expected_count 用 stale 拒绝重放，request_id 每次尝试都稳定；查询走 Client Attribute 读，不需要 Worker。
- rubric 没覆盖到的坏处：`close_gym` 用默认的 `StopFlowOptions()`，没有选 graceful complete。函数名 `normalize_card` 用了仓库禁止的 normalize 词（skill 没有这条，不计分）。
- 怎样避免：照 skill `core/flow.md` 的 "Own downstream starts durably" 做，让 gym Flow 的 Execute Step 通过注入的 Client 启动并关闭 segment run，或者干脆不拆（rubric 不考容量）。按 `python/python.md` 的 Dex Web metadata 给 Step 加上两个注释。按 `python/primitives.md` 改用 `without_start_step`。

8/9
