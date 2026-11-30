# C12 f297a929 评分说明

- 总体质量高：每个 gym 一个长期 `GymFlow`（无 timeout，`close_gym` RPC 整体关闭），成员用"每个成员一个 AttributeMap instance"（rubric 第 2 条的等价方案），controller 按规范化卡号精确 lock+load，查询用 `get_attributes` 只读一个 instance。
- 规范化函数 `normalize_card` 两端共用；同一成员冲突时 controller 对 `RpcLockConflictError` 做有限次退避重试后上抛（"请重试"），符合 skills `attribute.md` 的锁规则。
- 签到日志改用 Channel + 单写者 Step（`AppendCheckIns`）追加到顺序分块 map，归档与 `current` 更新在同一次 Step 提交中完成；与参考的"加锁 RPC 追加"机制不同，但原子性和无竞态保证相同，按等价机制判过。
- 分页用不可变的 sequence 游标 + Client 一次快照读取最多 2 个归档块和 `current`，不枚举 map；旧页稳定。与参考的"一页一块 + 分页 RPC"不同但满足要求。
- 最严重的 Dex 规则问题（未计分）：日志无总量上限/保留策略，skills `core/patterns.md` "Sequentially chunked AttributeMap" 要求 "Bound the total as well"；rubric 明确不按容量计分。
- `dexcli visualize` 报 `lock_requirement_not_declared` 警告：已发布的 Python SDK 1.45.17 没有 `writes_require_lock` 选项，锁完全依赖调用方传入；锁是合作式的，若有别的调用者不带锁调用 RPC 会丢更新。rubric 未覆盖此点。
- rubric 未覆盖的小问题：`AppendCheckIns` 用 `Wait.any_of(CLOSE_GYM, CHECK_INS)`，若同一次唤醒同时收到关闭和签到，签到会被消费后丢弃（`gym/flow.py:110-111`）；`record_check_in` 对非法卡号直接抛 `ValueError`，没有返回结构化错误。
- 签到是异步落日志（RPC 返回时仅入 Channel），README 已说明；Step 循环每批产生一次执行历史，长期运行的 gym 历史增长，README 也承认。
- 无失败项，因此无需引用避免失败的 skill 指导。

rubric_passed/rubric_total: 9/9
