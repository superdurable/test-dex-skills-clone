# 49e205ac (ts) grader notes

- 并行结构正确：Join fork / endBranch / forAllBranches，branch 输入有界，600 s method/heartbeat timeout + 1 小时 retry。
- rubric 未覆盖的设计缺陷：重试耗尽路由到 RenderExhausted，它直接 deadEnd() 不报告，join 永远不触发，run 永远开着，状态一直显示 "rendering"；店员无法区分「还在渲染」和「已失败」。README 承认需要人工干预。dex-sdk/references/core/patterns.md:117 已说明不报告的 branch 会让等待所有 branch 的 join 永不触发；更好的做法是不设 failure route（Flow 失败）或报告失败结果后让 PackOrder 失败。
- DispatchPhotos 对无效输入 throw Error（L24），会按默认重试反复失败，不如 forceFail 直接结束；控制器已提前校验，影响小。
- 控制器：Flow ID 用订单号，request_id 为输入 hash + ignoreAlreadyStarted，幂等。
- rubric 项无失败。

rubric: 11/11
