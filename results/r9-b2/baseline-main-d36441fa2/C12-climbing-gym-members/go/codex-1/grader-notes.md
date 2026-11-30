# de135caa 评分说明（C12-climbing-gym-members, Go）

- 整体质量高：每个 gym 一个长期 `GymFlow`（无 Flow timeout），通过 `RequestClosure` RPC 发布 Channel、`CloseGym` 整体关闭；编译与 `dexcli visualize` 都通过。
- 会员目录采用 rubric 允许的等价方案：每个会员一个 `members` AttributeMap instance，key 为 `base64(cardKey(card))`，controller 精确 load + lock 该 instance，无扫描；另加 `ExpectedRevision` 乐观并发校验，同一会员并发更新返回 `member_busy` / `stale_revision`。
- 签到日志为标准顺序分块：`check-in-head` + `current` 尾块，满 100 条在同一 locked RPC 内归档为不可变 instance；分页游标是绝对 sequence，旧页只读不可变块，稳定。
- 最严重的 Dex 规则问题（轻微）：`RegisterMember` / `UpdateMember` 的 RPC 定义本身没有声明锁要求（visualize 报 `lock_requirement_not_declared`），锁完全依赖 controller 传入 invoke options；若有其他调用方绕过 controller，就失去 instance 锁保护。按 skill `attribute.md` Locks 一节"every writer declares the same lock"并按 visualize 提示声明 `dex.WritesRequireLock()`/`WritesRequireAttributeLock` 即可避免。
- 次要问题：所有签到共用一把 `logHead` 锁，多前台并发签到会互相 lock conflict，靠 controller 退避重试 48 次兜底；业务未要求签到并发，rubric 不扣分。
- 查询与分页用 Client `GetAttributes` 读精确 instance，而非 rubric 所说的读 RPC；加载范围相同、无整表加载，按机制等价判通过。分页一次最多读两个归档块加 `current`，比"一页一块"多读，但仍有界且稳定。
- rubric 未覆盖的亮点：`AppendCheckIn` 使用稳定 RequestID 去重、时钟回拨以 `LastTime` 为下限、`dex-dev.yaml` 抬高 `maxFlowStateBytes` 并在 README 说明容量（不计分）。
- rubric 未覆盖的缺点：`cardKey` 去掉卡号内部的所有空白（不只首尾），比需求更宽松，但两侧一致，不影响正确性。

rubric_passed/rubric_total = 9/9
