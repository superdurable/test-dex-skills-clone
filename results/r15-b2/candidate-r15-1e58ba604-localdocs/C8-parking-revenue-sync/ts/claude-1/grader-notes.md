# c5969d8f / C8-parking-revenue-sync 评分笔记

- 总体：设计完整且正确。一个 `ParkingSyncFlow` 每份协议；`Scheduler` 用 `anyOf(Timer 6h, run-now, skip-next)` 并以 `goToMany(Scheduler(n+1), Collect(n))` 保持节奏；`Collect` 读 meters、`Book` 调 ledger，reference 为 `<agreementId>:export:<n>`；`Book` 设 3 次重试、12h total duration、2.5h method/heartbeat timeout，并传 `cancellationSignal`。
- 人工恢复：`ExecuteFailure` -> `RecordFailure` 记录 `recoveryError.detail` -> `AwaitDecision` 等按 n 键控的 ChannelMap；决策 RPC 持 `progress` 锁检查并移除等待项后同一 commit 发布，保证每次失败只接受一个决策。
- 结束：`Finish` 在 booked+skipped 达到总数且无待决策时 `gracefulComplete`，属于显式计数方案，等价于参考答案。
- 客观检查：compile 记为 fail。原因不是源码：`package-lock.json` 来自另一个项目（name `run`、`typescript ^7`、`@types/node ^26`），与 `package.json` 不同步，`npm ci` 直接报 EUSAGE。在 scratch 副本中删掉 lock 重新 `npm install` 后 `tsc --noEmit` 通过（未改动 workspace）。
- 最严重的 Dex 规则问题：无。
- 次要问题（rubric 未覆盖）：所有状态（包括逐次增长的 `bookings` 和 `skipped` 列表）放在单个 `progress` Attribute 里，360 次导出时会膨胀，且每个写入都争同一把锁；按 skill 的 AttributeMap 指引，把失败项放进以导出号为键的 AttributeMap 会更细粒度。`requestRunNow`/`requestSkipNext` 读未加锁快照，属于可接受的替代。
- rubric 漏项：没有检查交付物能否用其 lock 文件复现安装；本次 compile fail 完全来自 lock 文件。
- 若遵循 skill 中“本地验证：干净安装后 typecheck”的检查清单，可避免 lock 文件不同步导致的 compile fail。
- services log：ledger 被拒 6 次（两个导出各 3 次），无业务键重复入账，无同键多 reference。

12/12
