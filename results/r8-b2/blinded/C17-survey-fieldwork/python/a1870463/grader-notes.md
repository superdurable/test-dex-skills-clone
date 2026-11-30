- 整体质量较高：FieldworkFlow 是独立的 top-level Flow，Flow ID 就是 fieldwork number；StartFieldworks 在 Execute 里通过 Client 启动它，Request ID 是完整请求的 sha256，并设了 `ignore_already_started`（SDK 1.45.17 遇到不同 Request ID 会抛 `FlowAlreadyStartedError`，所以准入检查是成立的）。每次启动都带 30 天 Flow timeout。结果靠 report RPC -> Channel 加 reconcile Timer（`describe_flow` + `get_attributes`）持久跟踪；quick 收尾时先 `stop_flow` 剩余的 fieldwork 再关闭；没有用锁，也不存在锁内调用 Client 的问题。
- 最严重的问题（第 5 项失败）：被拒绝的准入（编号已被别的请求占用）记成 `ENDED` 并计入 quick quorum（`study_flow.py:208-214,229,289-291`），quorum 是 `(n+1)//2` 而不是 `min(ceil(n/2), admitted)`。被拒绝的编号越多，quick study 越早关闭，可能一个已准入的 fieldwork 都没结束就把它们全部停掉。
- full study 不受影响：被拒绝的编号已提前记成 ended，所以 full study 实际等的正好是全部已准入的 fieldwork。
- rubric 没覆盖的地方（不计分）：run 隔离不完整。`CloseStudy` 和 reconcile 用的都是 latest run：`stop_flow(number)` 可能停掉团队重试产生的替代 run；reconcile 发现 `run_id` 不一致就记 failed，即使被认领的 run 其实已经完成并带有计数（README 承认了这一点）。
- 其他备注：fieldwork number `<study>-fw-<panel>` 没有长度前缀，(`A-fw-B`, `C`) 和 (`A`, `B-fw-C`) 会撞号；撞号只会走被拒绝准入的路径，不会混跑。面板服务的失败用 `graceful_complete(FAILED outcome)` 收尾，而不是让 Flow 失败，这可以接受。
- 好的地方：report RPC 用 `report:<flow>:<run>` 作 Request ID；报告只认已认领的 `run_id`；fieldwork 的 Execute 里有 30 天时钟兜底；500 个 panel 用 Semaphore 限制并发。
- 能避免失败的 skill 指引：`dex-app-builder/SKILL.md` 的规则 "Child jobs with their own identity are top-level Flows"（详见 `flow.md#child-jobs-with-their-own-identity`）原文要求 "record a rejected admission and never wait for, count, or stop that run"。照做的话，quorum 会按已准入的数量算，即 `min(ceil(n/2), admitted)`。
8/9
