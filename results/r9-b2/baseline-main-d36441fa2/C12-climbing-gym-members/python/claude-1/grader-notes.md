# C12 a9260358 评分说明

- 总体质量：设计正确、紧凑。每个 gym 一个长期运行的 `GymFlow`（`gym-<id>`），会员采用 rubric 认可的"每个会员一个 AttributeMap instance"替代方案，按精确实例 lock + load；签到走 RPC -> Channel -> 单写入 Step（`AppendCheckIns`），100 条一块，`current` 加不可变归档块；分页游标锚定在序号上，旧页稳定。
- 最严重的 Dex 规则问题：`AppendCheckIns`（gym/flow.py:85）缺少 `dex:group` 和 `dex:explanation` 指令，`dexcli visualize` 报 2 个 error（visualize fail）。SKILL.md 规定 "Give each local Step its `dex:group` and `dex:explanation` directives"，还要求 "fix every `dexcli visualize` error diagnostic before handoff"。README 自己承认没跑通 visualize，也没加注解。
- 次要问题：`MEMBERS` 定义没有声明 lock requirement，visualize 给出 `lock_requirement_not_declared` warning。运行时两个写入 RPC 都由 controller 传同一个实例锁（app.py:64-67），所以正确性没问题；skills 把这项检查列为可选。
- rubric 没覆盖的弱点：RPC 不自己调用 `canonical_card`，直接信任 payload 里的卡号（flow.py:122,129,144），绕过 controller 直接调用 RPC 时会写出非规范 key 的会员。参考答案在每个 RPC 里都做了规范化。item 3 按业务行为判 pass，但这里是个防御缺口。
- rubric 没覆盖的弱点：`record_check_in` 没有去重，客户端重试会产生重复签到（README 已说明）；签到异步入队，调用返回后要稍等才出现在日志里；关闭 gym 用 `StopType.TERMINATE`，没有用 graceful complete。
- rubric 没覆盖的优点：签到走 Channel + 单写入 Step，完全符合 skills 的 "Frequent concurrent appenders go through a Channel" 规则，避免了对 `current` 块的锁冲突；分页在一次 `get_attributes` 里读同一份已提交快照；update 只合并非空字段，同一会员的两个并发修改都不丢。
- 可避免失败的 skill 指引：按 dex-app-builder SKILL.md 的 "Strict FDG 2.0" 和 "The graph reads from source" 两条给 Step 加 group/explanation，并在交付前修掉 visualize error，就能消除唯一的客观失败。
- 9/9
