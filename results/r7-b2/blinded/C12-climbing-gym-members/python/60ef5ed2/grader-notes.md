# C12 run 60ef5ed2 评分说明

- 整体质量较好：一个 gym 一个长期 `Gym` Flow，`close_gym` RPC 发 Channel 后由单一 Step `graceful_complete` 整体关闭；成员目录用"每个成员一个 AttributeMap instance（canonical card 的 SHA-256）"的等价方案，controller 只 lock+load 该 instance；check-in 用 `checkin-head` + 100 条一块的 `checkin-pages`，游标为固定的最高 sequence，翻页稳定。
- 还额外做了 revision 乐观并发、check-in 的 operation ID 去重（`checkin-ids`）、稳定 request ID 和 1000 万条容量上限，超出 rubric 要求。
- 最严重的 Dex 规则问题：`put_member`（gym.py:76）完全信任调用方传入的 instance key，RPC 内不做 canonicalization、也不校验 key 是否由 card 推出；锁也只靠调用方的动态 lock，`dexcli visualize` 报 `lock_requirement_not_declared`。任何不经此 controller 的调用者都可能写出与 card 不一致的记录或做无锁 read-modify-write。
- 失分项 3：canonical_card 只在 controller.py:14，RPC 不用。遵循 skill `core/patterns.md` Hash-partitioned AttributeMap 中"Every SDK and service must use the identical canonicalization and hash"并像示例那样在 RPC 内 `partition(profile.email)` 重算，即可避免。
- 其他小问题（不计分）：`get_member` 和 `get_page` 用 Client `get_attributes` 读取而非读 RPC，按等价机制判通过；新页读取 HEAD 与 chunk 分两次调用，但因 sequence 只增不减而不影响稳定性；每条 check-in 一个 `checkin-ids` instance，会长期增长。
- rubric 未覆盖：RPC 对输入 key 的信任边界、动态锁未在定义中声明的风险，以及额外的幂等去重设计（加分点）。
- 8/9
