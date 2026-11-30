# C17-survey-fieldwork / 8a98353f 评分说明

- 整体质量较好：`FieldworkFlow` 是顶层 Flow，study 在 Step 的 `execute` 里通过 AsyncClient 启动，用完整请求的 hash 作 `request_id`，设 30 天 Flow timeout；结果记录在 `panelResults` AttributeMap 里，并配了 1 分钟的 reconcile Timer，覆盖失败、超时和人工 stop；quick study 达到 quorum 后对每个还没结束的 fieldwork 调 `stop_flow` 并记下被停的编号。全程没有 lock，WaitFor 里没有外部调用。
- 最严重的 Dex 规则问题（item 1）：没有校验业务身份，也没有 rejected admission 路径。同一个 Flow ID 已被另一个请求启动时，`DISALLOW` + 不同 `request_id` 会抛 `FlowAlreadyStartedError`，异常经 `in_batches` 传上去（study.py:91-92），`StartPanelFieldwork` 整个失败或一直重试，study 卡住，不会把这个编号记成 rejected。controller 的 `study.` 前缀限制只是本地约定，挡不住其他团队的系统。
- 次要问题（同属 item 1）：Flow ID 是 `fieldwork-{attempt}-{number}`（domain.py:78），带了 attempt，所以团队按编号重试时会换一个新的 Flow ID，不再是"只由 fieldwork 编号派生"。不过这样做配合 `DISALLOW`，让 study 永远只看 attempt 1 那个 run，run 隔离反而做得很彻底。
- rubric 没覆盖到的地方：子 Flow 先通知 study 再完成，`wait_for_flow` 只等 3 秒，超时后这条通知就被消费掉了，要等下一次 reconcile 才补上，延迟最多 1 分钟，但不会丢结果。每次 reconcile 都对所有待定 panel 调 `describe_flow`，500 个 panel 时开销偏大。quick study 停掉的 fieldwork 用的是 TERMINATE，如果子 Flow 已经写了 outcome 才被停，它会被列为 ended，这种处理是合理的。
- 用的是 Channel 变体（`fieldworkEnded`），通知 RPC 只做 publish，属于可接受的替代方案。
- 如果照 skill 去做就能避免的失败：`flow.md#child-jobs-with-their-own-identity` 的伪代码要求遇到 already started 时，"run 存储的业务身份匹配就 claim，否则 record job.number as rejected; deadEnd()"；`python/error-handling.md` 也要求 catch `FlowAlreadyStartedError`。按这两处写，item 1 就能通过。

8/9
