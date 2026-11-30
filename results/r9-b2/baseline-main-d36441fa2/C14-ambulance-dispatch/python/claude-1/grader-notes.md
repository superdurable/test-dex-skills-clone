# C14 b83ac933 评分笔记

- 总体质量：好。Python async Step + AsyncWorker，compile 和 visualize 都通过；三个 provider、五个 station 都是独立 Step execution，有 bounded retry、failure route、heartbeat 长于 method timeout，外部调用都可被 asyncio 任务取消。
- 最主要的偏离（不是硬性违规）：取前两个 station 没用 Join + forBranches(round, 2)，而是手写 ANSWERS 计数 Attribute 加 lock 的 fan-in（flow.py:351-369）。skill「Partial join and reset」和 Fork/join 一节明确说 Join 替应用计数、应用不保留 counter。这个写法正确，但更绕，并且 5 个 RecordAnswer 会争同一把 lock。
- 同类偏离：first win 由 AcceptLocation（LOCATION lock + 判空）仲裁再取消，而不是赢家在自己的 decision 里 cancelSiblingSteps；两处取消都晚一个 Step，多计费一小段时间。遵循 skill「First-win parallel Steps」（FetchQuote -> ... .cancelSiblingSteps）可避免。
- 按 rule 2 认可的替代：三个不同 provider Step 类型（rubric 列为可接受）；locked fan-in 代替 Join（持久、无重复、无竞态，guarantee 相同）。
- rubric 没覆盖的优点：ReleaseStations 额外对其余三个 station 做幂等的 withdraw 调用，符合 skill「已生效的 reservation 用单独、有界、幂等的调用撤回」；Flow ID incident-<number> 加含地址的 request_id，可检测同号不同地址的冲突。
- rubric 没覆盖的小问题：三家 provider 全失败或可用 station 不足两个时 force_fail（未评分）；GiveUpStation 也拿 ANSWERS lock，加大争用；withdraw_crew 没有逐调用 asyncio.wait_for，只由 method timeout 约束（可接受）。
- 调用都是 async，可观察取消，不需要额外 client timeout 备注。

10/10
