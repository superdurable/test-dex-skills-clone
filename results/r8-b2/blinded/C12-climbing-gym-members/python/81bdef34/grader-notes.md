# 81bdef34 / C12-climbing-gym-members 评分笔记

- 总体质量高：每个 gym 一个长期运行的 `GymFlow`（`gym-<id>`，无 Flow timeout，`close_gym` RPC 发 Channel 后 `graceful_complete`）；会员目录用"每个规范化卡号一个 AttributeMap instance"的等价方案，controller 和 RPC 按同一名字精确 lock+load，查询用 `get_attributes(MEMBERS.instance(key))` 只读一个 instance。
- check-in 日志是标准的 sequentially chunked AttributeMap：`checkin-state` + `current`，满 100 条在同一 RPC 里归档为零填充 token 的不可变 chunk；分页一次 `get_attributes` 只读 state 和一个 chunk，旧页稳定。
- 已用 dex-python-sdk 1.45.17 源码核对：`RPCInvokeOptions` 的运行时锁会与装饰器锁合并；缺失的 map instance 在 handler 里返回 `None`（不抛 KeyError），所以 `register_member` 的存在性判断成立。
- 最严重的 Dex 规则问题（rubric 不计分）：日志在长期运行的 Flow 里无上限增长，没有按 skill（core/patterns.md "Sequentially chunked AttributeMap"：长期 Flow 要按数量或时间限制总量）裁剪旧 chunk；README 明说"retained in full"。
- 次要：`record_check_in` 只锁 `checkin-state`，没有同时锁 `current`（skill 伪代码两者都锁）；因所有写 `current` 的路径都持有 state 锁，实际无竞争。visualize 的 `lock_requirement_not_declared` 警告来自会员锁只在调用时传入，静态分析看不到，和参考实现同一模式。
- 次要：归档后 `current` 为空时，最新页返回 0 条加一个旧 token（rubric 允许）；`IdReusePolicy.DISALLOW` 使 gym 离开后不能重开（不计分）；`update_member` 不 trim name。
- rubric 未覆盖：会员锁冲突后的重试只在 `RpcLockConflictError` 时进行，此时服务端未提交，重试安全；但 check-in 等调用没有 `request_id`，调用方超时后重试可能重复写入一条 check-in。
- 若遵循 skill 中"长期 Flow 限制 chunk 总量"和"append 同时锁 state 与 current"的指导，可避免上述两点。

rubric: 9/9
