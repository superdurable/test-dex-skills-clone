# e33ef883 / C18-translation-accounts 评分笔记

- 总体：质量高。翻译是以提交号为 ID 的顶层 `TranslationFlow`，同时承担提交职责。账户 Flow 用 25 个固定槽从 `waiting-documents` Channel 取文档，通过 `GrantTranslationSlot` RPC 放行翻译，再按 run ID 用 Timer 轮询 `describe_flow_run`，翻译 run 关闭后才释放槽位。这种轮询正是 skills `flow.md` 推荐的"按 run ID 读状态"做法。
- 关闭流程完整：admission-gate 锁让提交和关闭串行；空闲槽靠 `WAKE` 通知结束；所有槽结束后，剩余文档经 `ReturnDocumentToOffer` 交回各自翻译 Flow，延迟 300s 重投，然后 force_complete。
- 最严重的 Dex 规则问题：objective `dexcli visualize` 失败，原因是所有 Step 都缺 `dex:group`/`dex:explanation` 指令（20 个 error）。rubric 不评这项。按 skills `references/rust/rust.md` 和 `fdg-authoring.md` 的 FDG 指令要求写就能避免。
- 次要问题 1：`OfferToAccount` 和 controller 里遇到 `RpcLockConflict` 时，在 Execute 中用 `std::thread::sleep` 忙等重试（最多 40 次）。有上界，之后转入持久的 Timer 重投，所以不丢文档，但会占着 Worker 线程。
- 次要问题 2：`SLOTS_ALIVE`、`RUNNING`、`CLOSING` 的初值只靠 `OfferToAccount` 的 start options 设定，`LaunchSlots` 自己不初始化。如果从别处（比如 Dex Web）启动账户 Flow，`SLOTS_ALIVE=0`，关闭时就不会等运行中的槽结束。
- 次要问题 3：被 stop 的等待中文档在轮到它之前一直占着 waiting 名额（README 已说明）。被拒文档每 30s 就 GoTo 一次，满载时历史增长很快。不过历史不限制 run，可以接受。
- rubric 没覆盖的优点：放行和交回都带 epoch，并用 run_id 定向调用，这样 operator retry 产生的新 run 不会被旧队列条目误放行。vendor 4xx 直接 force_fail，不浪费重试。services-summary 中 `applied_more_than_once` 和 `several_references` 都为空。
- rubric 没覆盖的缺点：没有 SubFlow，账户和翻译之间每次放行和轮询都是跨 Flow 调用。按 skills 的 "Flow boundaries" 说法，这类每 5s 一次的只读轮询成本可以接受，但增加了复杂度。
- ureq 是阻塞调用，无法观察取消；设置了 6.5h client timeout，符合推荐做法。

rubric_passed/rubric_total = 10/10
