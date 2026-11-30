# 580b8f4a / C3-auction-bids 评分笔记

- 总体质量高：compile 和 `dexcli visualize` 都通过。`PlaceBid` 只校验后 publish，不加锁；`RecordBids` 是唯一 consumer 和唯一 writer；50 条一个 chunk 存在 AttributeMap 里，每归档一个 chunk 就删掉往前第 40 个；30 天 Timer 每轮重新注册；controller 通过 Client 读取分页和状态。
- 设计上的不同：bids 和 `EndMarker` 放在同一个有序 Channel `lot-intake` 里，代替参考答案的两个 Channel 加 AnyOf 声明顺序。按 FIFO 天然保证"end 之前接受的 bid 先记录"，所以按评分规则 2 通过了第 5 项和第 16 项。
- 最严重的 Dex 规则问题（第 4 项不通过）：`src/lot/flow.rs:269-277` 中 seller end 的 drain fallback `StepMovement::to(&RecordBids, input.clone())` 没有携带"已结束"状态。`PlaceBid` 读 `ended-by-seller` 时不加锁（:194），按 attribute.md 的说法，未加锁的读在 commit 时不会被重新检查，所以可能有 bid 在 marker 之后 commit。这时下一轮只看到 bids，执行到 :277 `go_to(RecordBids)`，run 会一直开着，直到 30 天后 Timer 触发，以 `OUTPUT_UNSOLD` 完成，completion output 和实际情况矛盾。作者在 README:19 和 flow.rs:270 都注意到了这个 race，但没有处理 fallback 之后怎么结束。
- 对照 skill：core/patterns.md 的 "Idle Timer with Resolution" 让 fallback 回到 `AwaitInbound(pendingResolution)`，WaitFor 改成 `Until(Replies.AtLeast(1))`，drain 完再去 `Resolve`。照着做就能避免这个问题。
- 次要问题：`lot_state` 把所有非 Running 的 run（包括 Failed 或 Terminated）都当成 Unsold；状态只看 Attribute 和 Flow 状态推断，不读 completion output。`execute_load_channel(&INTAKE)` 每次加载全部待处理消息，这其实不需要。`src/runtime.rs` 这个模块名在 Dex 命名习惯里属于泛名。
- rubric 没覆盖到的好的方面：controller 给每个 bid 一个固定的 request ID，重试时不会重复；`list_bids` 发现 chunk 正好在归档时会重试，并检查结果连续，避免读到半页。
- rubric 没覆盖到的坏的方面：第 5 项只要求有 drain，没有检查 fallback 之后能不能真正结束；第 10 项没有要求 completion output 和状态 Attribute 一致。
- rubric_passed/rubric_total: 15/16
