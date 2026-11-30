# C17-survey-fieldwork / 231599e6 评分说明

- 总体：结构清楚。FieldworkFlow 是顶层 Flow，Flow ID=fieldwork number。它用稳定 Request ID 加 ignore_already_started 启动，有身份核对，有 30 天 Flow timeout 加 HANDLER，handler 会停掉 panel。panel reference 用 `flow_id:run_id`，持久 Timer 轮询状态，WaitFor 里没有外部调用。panel 调用的位置和幂等性都做得好，日志里没有重复 apply。
- 最严重的 Dex 规则问题：study 只读子 Flow 的 OUTCOME Attribute，从不读子 Flow 的终态（DescribeFlow 或 search）。被 StopFlow 停掉或 Step 失败而关闭的 fieldwork 永远不算 ended，所以 full study（item 4）、quick quorum（item 5）和 StopRemaining（item 6）都会无限等。
- 被拒的 admission 被记成 `failed` 并写进 ENDED（item 1），还会计入 quorum。needed_to_close 用 n，没有用 min(ceil(n/2), admitted)（item 5）。
- Client 由构造后的 setter `bind_client` 注入，没有走 Flow 构造器（item 6）。这违反 constructor injection 规则。
- objective：compile 通过，visualize 失败，共 17 个 error。原因有两个：一是 Step 之间用构造后赋值的可变字段连线（`self.await_fieldwork = None` 之后再赋值），导致 dynamic_class 和 unknown_step_target；二是缺少 `dex:explanation` 和 `dex:group` 指令。rubric 不给这些分，但它们说明连线方式不符合静态 Step 注册的要求。
- rubric 没覆盖的问题：fieldwork number `FW-<study>-<panel>` 没有长度前缀，(`A-B`,`C`) 和 (`A`,`B-C`) 会撞号。panel 失败时子 Flow 以 graceful_complete 结束，没有 ForceFail；因为用的是 ALLOW_IF_NOT_RUNNING，仍能重开。fieldwork 每 30s 轮询一次，几周会产生大量 Step 执行。
- 做得好、rubric 没加分的地方：handle_timeout 会先停 panel 再 force_complete。子 Flow 的 stop RPC 经自身 Step 调 panel stop，这样 study 发起的停止确实会停止付费。
- 可避免失败的 skill 指引：
  - item 4/5/6：flow.md 的 "Child jobs with their own identity" 写明 reconcile 要先读 DescribeFlow 终态，"An absent Attribute is an absent outcome"；对 StopFlow 返回的 not found、closing 视为已停（control-structures.md）。
  - item 1/5："otherwise the run is not this parent's child, so never wait for, count, or stop it"。
  - item 6：control-structures.md 的 "Inject a Client provider through the Flow constructor"。
  - visualize：python primitives.md 的 "Create each Step instance once in the Flow constructor"，以及 FDG 2.0 的 explanation 和 group 指令。

rubric_passed/rubric_total: 5/9
