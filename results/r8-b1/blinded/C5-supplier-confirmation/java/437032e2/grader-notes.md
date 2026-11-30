# 437032e2 / C5-supplier-confirmation 评分笔记

- 整体质量高：Java 编译与 `dexcli visualize` 均通过(仅 2 个 start_input_unresolved warning)。设计几乎逐行对应 skills `core/patterns.md` 的 Decision with Deadline + Close a reply window：三个 RPC 在 `answer-window` 锁下检查/发布/关窗，`AwaitSupplierAnswer` Execute 持同一锁、SYNC、加载三个 Channel，Timer 分支用 size 检查转 `TakeLateAnswer`。
- 采用"同一时刻"定义(a)(服务器提交顺序)，并同时保留 AnyOf 中 confirm 先于 decline 的声明顺序(定义(b))，README 明确说明。
- 买家取消是同一 AnyOf 中的 Channel Condition，未用 StopFlow；履约调用在单独未加锁 Step，幂等键为 Flow ID，失败有 `onExecuteFailureProceedTo(RecordHandOffFailure)` 保留 CONFIRMED 结果。
- 最严重的 Dex 规则问题(轻微)：加锁的 `AwaitSupplierAnswer` Execute 没有显式的短重试预算(`executeRetry` maximumAttempts/totalDuration 与 `executeMethodTimeout`)，违反 reply window 规则 "Give the locked Execute an explicit short retry budget"；若 Execute 反复失败，所有答复 RPC 会在默认长重试期间持续锁冲突。
- 控制器未按 skill "Callers retry a lock conflict with bounded backoff" 处理 RPC 锁冲突：并发时锁冲突会落到 Main 的通用 catch 变成 HTTP 500。
- `FlowNotActiveOrNotFoundException` 同时涵盖"不存在"，控制器对不存在的 PO 也回 WINDOW_CLOSED；skill 建议读取 retained Flow 区分两者。
- rubric 未覆盖的点：上述锁 Execute 重试预算与调用方锁冲突重试均未评分；Timer 触发后、Execute 取锁前提交的答复会被采纳(skill 明确说明这是窗口的提交顺序边界，非硬截止)，rubric 按 item 4(a) 接受。
- 结果同时写入状态 Attribute 与 completion output，可在 Flow 关闭后读取，超出 rubric 最低要求。
- 若遵循 `core/patterns.md` "Close a reply window" 的 Rules 第 4、5 条(短重试预算、调用方有界重试锁冲突)即可避免上述两个小问题。

rubric_passed/rubric_total: 13/13
