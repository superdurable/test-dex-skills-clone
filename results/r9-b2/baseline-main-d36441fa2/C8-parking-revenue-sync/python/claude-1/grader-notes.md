# C8-parking-revenue-sync / 1f180c77 评分笔记

- 总体质量高：单个 `ParkingSyncFlow`，`ScheduleExport` 用 `AnyOf(Timer 6h, SCHEDULE_COMMANDS.for_one())`，触发后 `go_to_many(ScheduleExport(n+1), BookExport)` 不漂移；最后一个 slot 用 `FinishAgreement` 的 `graceful_complete`，不会取消待决的人工等待。
- 精确一次：reference 为 `<flow_id>:export:<seq>`，位于 `BookExport.execute`；重试 3 次，`total_duration` 8h 覆盖三次慢尝试；`ExecuteFailure` 路由到 `RecordExportFailure` 记录 `recovery_error.detail`。
- 人工恢复：`FAILURE_DECISIONS` ChannelMap 按 seq 分键；决策 RPC 在 `PROGRESS` 锁下检查并移除失败项再 publish，同一 commit 认领，杜绝残留消息。
- 与参考的差异（均判等价通过）：run-now/skip 用一个 Channel 携带 "now"/"skip" 值而非两个 Channel；retry/skip 用一个 ChannelMap 携带 `Decision.action` 而非 `AnyOf` 两个 ChannelMap；状态集中在一个 `Progress` Attribute，用 `get_attributes` 读取。
- 未发现 Dex 规则违规。小瑕疵：`export_now`/`skip_next_export` 无锁读取 `slots_passed`（只影响最后一个 slot 附近的拒绝判断，属不计分范围）；整个状态放在单个 Attribute，所有写入共用一把锁，规模大时有争用；失败后被人工 skip 的导出窗口金额不会滚入下一次（业务未定义）。
- 客观检查 compile=fail（visualize 因此 skipped，flowFiles 为空），说明在安装阶段之前就退出；代码本身已在 Python 3.14 下由 agent 实际跑通（`.dev/worker.out` 有真实重试日志）。推测原因是 `pyproject.toml` 有 `[project]` 但无 `[build-system]`/包发现配置，flat layout 同时含 `parking_sync/` 包与 `controller.py` 模块，`uv pip install -e .` 失败（未复跑验证）。
- rubric 遗漏：未检查项目可安装性（打包配置）；未考察 skip 失败导出后的金额去向。
- 相关 skill 指引：现有 skills 未给出 Python 项目打包布局指引（只提到读取 `pyproject.toml` 版本）；rubric 项全部通过，无对应 skill 缺口；compile 失败需在 skills 中补充可安装的 `pyproject.toml` 模板才能避免。
- rubric_passed/rubric_total: 12/12
