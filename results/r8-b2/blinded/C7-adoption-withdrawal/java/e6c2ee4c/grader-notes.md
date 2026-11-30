# e6c2ee4c / C7-adoption-withdrawal 评分说明

- 总体质量高：HomeVisitFlow 是独立 Flow，由 Execute 通过 Client 以稳定 Flow ID（home-visit-HV-<n>）启动，结果通过 recordVisitResult RPC 发到 visit-results Channel，属于 rubric 认可的替代设计；另有每日 reconcile Timer 读取 visit 自身状态，覆盖 visit 回报失败、21 天超时或被别人停掉的情况，durable 性比纯 Channel 回报更好。
- 撤回竞争处理严谨：application-status Attribute 作为唯一裁决者，withdraw/decide RPC 与 ApplyVisitResult 共用该 lock；两处 wait 都把 withdrawals 声明在最前，所有 Execute 先查 WITHDRAWN，canonical order 下 Timer 先赢也不会吞掉撤回。
- StopFlow 处理符合 skill：not found/not active 视为已停，closing 且仍 RUNNING 时抛错让 Step 重试，并先校验 visit 归属本 application；21 天 timeout 在 application 启动、partner 直接启动和 retry 三条路径都生效。
- 最严重的问题（未扣分，属于次要）：Client 通过 ClientVisitGateway.bind() 在构造后写入 volatile 字段，并且 Main.java 在 DexRuntime.start（Worker 已开始拉任务）之后才 bind，重启后恢复的 Step 可能先遇到 null Client 而 NPE，只能靠默认重试兜底。参考答案用 Supplier<Client> + holder 也是构造后设置，因此按 rubric 判通过；更好的写法是 skill patterns.md「Inject a Client provider through the Flow constructor」并在 Client 打开前不启动 Worker，或 provider 未就绪时抛出明确错误。
- rubric 没覆盖的问题：visit 团队手动 stop 再 retry 时，application 的 reconcile 若恰好看到 CANCELED 会直接判 NOT_COMPLETED 并 decline，与「visit 可被团队重试」的业务不完全一致；partner 先占用同号 visit（HV-<n>）时 application 直接 decline（REJECTED），是一个未说明的业务选择。
- rubric 没覆盖的优点：start options 带初始 status、IdReusePolicy.DISALLOW 加稳定 requestId 防重复启动、controller 对 RpcLockConflictException 有限重试、visit retry 用 ALLOW_IF_NOT_RUNNING 新 run 保留 21 天上限。
- 决策放在 decide RPC 内直接写 status 再由 Step 关闭，在 lock 下是正确的，但与「Step 拥有决策」的常见写法不同，未扣分。
- objective：compile pass，visualize pass（只有 4 个 start_input_unresolved warning，因 DTO 在 Model.java）。

14/14
