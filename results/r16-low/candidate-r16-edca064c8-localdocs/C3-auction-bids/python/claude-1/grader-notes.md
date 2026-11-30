# C3-auction-bids / 7a8e0f0e 评分笔记

- 总体：结构简洁，RPC 校验后无锁 publish 到单一 Channel `lot-events`，单个 `AwaitLotEvents` Step 按 FIFO 记录、`go_to(self)` 刷新 30 天 Timer，主循环正确；但历史存储、分页和关闭语义偏离 skills 规则。compile 通过，`dexcli visualize` 失败（`go_to(self)` 触发 `dynamic_class`/`unknown_step_target`，缺 `dex:explanation`/`dex:group`）。
- 最严重的 Dex 规则问题：关闭不排队也不 drain。`place_bid` 用无锁快照读 `end-requested`（flow.py:154）做准入，和 `end_auction` 不串行；收到 accepted 的出价可能排在 end 事件之后，被 flow.py:124 的 `dead_end()` 丢弃（README 自己承认）。同时 `dead_end` 不结束 run，Flow 永远保持运行（skills `core/step.md:85`）。
- 其他失败：bids 存在单个 `list[Bid]` Attribute（flow.py:72），每次执行整体读写 2000 条；分页在 controller 里读整份再切片，页号会随新出价漂移。
- RPC 写了等待 Step 读取的 Attribute `end-requested`，违反 inbound event loop 规则“RPC 只校验并 publish”；visualize 也给出 `lock_requirement_not_declared` 警告。
- 不计分备注：Channel 满时 controller 只重试 8 次后抛错（item 2 允许，记为备注）；inactivity 关闭也用 `dead_end`，若此时有出价并发 commit，会被告知 accepted 却无人消费（item 5 规定只记备注）。
- rubric 未覆盖的：Bid 的 `accepted_at` 在 RPC 里取 wall clock（可接受）；controller 在客户端重复校验一次（无害）；end 和 bid 共用一个 Channel，靠 FIFO 保证“end 之前的出价先记”，这个思路本身成立。
- 可避免失败的 skills 指引：`polling-and-timers.md` 的 Idle Timer with Resolution（每个关闭 Step 用 `ForceCompleteIfChannelsEmpty`，fallback 回等待 Step；RPC 不写 Step 读的 Attribute）可修复 item 4、5；`flow-shapes-and-state.md` 的 Sequentially chunked AttributeMap（只加载当前 chunk、按 chunk 删除并记录 oldest token、按页读取）可修复 item 7、9；`fdg-authoring.md` 的 Step 注册与 explanation/group 指令可修复 visualize。

12/16
