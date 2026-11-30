# 1bd5ef32 / C5-supplier-confirmation 评分说明

- 总体：设计紧凑且正确。单个 `po-answers` Channel 承载 confirm/decline/cancel，`AwaitAnswer` 用 `Wait.any_of(Timer 48h, ANSWERS.at_least(1))`，Execute 先查 `has_timer_fired()`，否则在已消费的消息里按 `_PRIORITY` 选出 confirm 优先（item 4 定义 (b)）。fulfilment 调用只在 confirm 分支的 `HandOverToFulfilment.execute`，参数是稳定的 PO 号，services log 里没有重复应用。
- 最严重的 Dex 规则问题：没有 rubric 级别的违规。客观检查 `dexcli visualize` 失败：`AwaitAnswer` 和 `HandOverToFulfilment` 缺少 FDG 2.0 的 `dex:group` 和 `dex:explanation` 指令（各 2 个 error）。按 skill `dex-app-builder/references/fdg-authoring.md` 和 `references/python/python.md` 给每个 Step 加上这两条指令就能避免。
- 时钟说明（不扣分）：RPC `_answer` 在 flow.py:120 用 Worker 本地 `datetime.now()` 和 `context.flow_started_at + 48h` 比较来拒收迟到的回复。它锚定在 Dex 记录的 Flow 开始时间、截止点相同，属于结果等价；Worker 时钟偏差只会让窗口边缘有秒级误差，最终结果仍由 Timer 决定。
- rubric 没覆盖的小问题：RPC 和 Execute 共用 `STATUS` 锁，但 RPC 不关闭窗口。wait 判定后、Execute 拿锁前到达的回复会得到 `accepted: true`，实际却不会被消费，回执有误导，结果本身不变。controller 在 `RpcLockConflictError` 时用固定次数加 sleep 重试，可以接受。
- rubric 没覆盖的优点：`ignore_already_started` 加 `request_id`，重复下单不会出错；状态 Attribute 和完成输出都带上 note、decided_by、fulfilment_number。
- 不足：没有给 fulfilment Step 设置显式的重试策略或失败路由，只能靠默认的无限重试；`smoke.py:18` 里有 `if False else` 这样的残留代码。

13/13
