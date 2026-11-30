# 97ddaaab (TypeScript) grader notes

- 整体：工程化程度高。HomeVisitFlow 独立顶层 Flow，RequestVisit 请求 visit service 后并行开轮询 Step 与 21 天 VisitDeadline Step；申请侧用 status 锁串行化 withdraw/decide RPC，等待里 withdrawals 放第一位并带 6 小时 reconcile Timer。
- 最严重的问题：撤回时不用 Client StopFlow，而是调 visit 的自定义 stopHomeVisit RPC。该 RPC 只在 visit-status=='scheduled' 时才停；visit 的 RequestVisit 还没提交（状态未设置，visitor 请求可能已发出）时返回 already-finished，申请照样以 withdrawn 关闭，visit 继续运行并派出 visitor。Worker 积压或 visit service 重试时这个窗口会变大。
- 优点（rubric 未覆盖）：stopHomeVisit 会主动调用 visit service 的 cancelVisit；但这可以在 StopFlow 之外另做，不能代替 StopFlow。
- rubric 未覆盖的问题：AwaitVisitResult 在 execute 里 sleep 轮询最长 22 天；DexRuntime 是构造器传入、bootstrap 后 set 的 holder（与参考的 provider 同类，判可接受）。
- 失败项分类：
  - 4: agent-slip — skills/dex-sdk/references/core/patterns.md:625 的 cancel 配方写明 `client.stopFlow(subFlowID())   // not found, not active, or closing counts as stopped`，640 行再次要求把 StopFlow 的 not found/not active/closing 当作已停止；agent 改用自定义 RPC，留下了未停止的窗口。
- 13/14
