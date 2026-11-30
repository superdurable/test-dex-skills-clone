# C7-adoption-withdrawal / 322f210c 评分笔记

- 总体：质量较高。compile 和 visualize 都通过。HomeVisitFlow 按 skill「Child jobs with their own identity」做成顶层子 Flow：稳定 Flow ID 和 Request ID、already-started 时做身份校验、21 天 Flow timeout 加 handler、report RPC 发到 Channel、每小时 reconcile。控制器的启动、两个 RPC 和 Attribute 读取都完整。
- 撤回没有用 cancel Channel，用的是 RPC 在 `application-state` lock 下设 WITHDRAWN、`withCancelingSteps` 取消等待中的 Step、再 StepMovement 到 `CloseWithdrawn`。各 apply Step 在同一把 lock 下复查 WITHDRAWN。按评分规则 2 算等价机制，item 3、5、6 判通过。
- 最严重的 Dex 规则问题（item 4 不通过）：撤回发生在 `StartHomeVisit` 执行 `startFlow` 期间时，RPC 取消了这个 Step，但已经发出的 `startFlow` 调用仍会生效。`CloseWithdrawn` 可能先拿到 not-found，按 NO_ACTIVE_VISIT 结束申请；随后家访才启动，`DispatchVisitor` 照样派出访视员。README.md:25 自己承认了这个 race。
- 能避免该失败的 skill 规则：`rpc.md`「Step code must honor cancellation… its external calls still take effect」，以及 `patterns.md` Cancel with child Flows「The recipe works only on the cancel-Channel path」。把撤回发布到 Channel，并在后续 wait 里用 AnyOf(撤回, 结果) 消费，就没有这个窗口。
- item 5 的说明：README 自称是 commit order 定义 (a)，实际不满足 (a)。`decideApplication` 已返回 ACCEPTED 之后，撤回仍会被接受并覆盖它。实际成立的是 (b) 的等价语义：决定或家访结果还没被 apply 时，撤回总能赢。README 的定义写错了。
- rubric 没覆盖的问题：(1) `CloseWithdrawn` 按派生编号 `visit-<n>` 直接 stop，没有确认这个编号是本申请认领的。在 CONFLICT 路径上，撤回可能误停伙伴机构的家访。(2) `ReportVisitResult` 调 RPC 时没带稳定 Request ID，skill 要求用 `report:<child Flow ID>:<run ID>`。(3) RPC 在 handler 里直接写结果状态，偏离了 `rpc.md`「Do not decide the outcome in the handler」，不过有 lock 兜底。
- rubric 没覆盖的优点：伙伴机构直接启动家访也走同一个 21 天 timeout；超时、被停止的家访靠 reconcile 判为 declined，不会卡住申请。
- rubric_passed/rubric_total = 13/14
