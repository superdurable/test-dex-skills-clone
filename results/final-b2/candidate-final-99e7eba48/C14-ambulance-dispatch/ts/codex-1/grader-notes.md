# 4e56c711 (TypeScript) grader notes

- 整体正确，代码紧凑：站点部分是 Join fork 加 `forBranches(round, 2)` 加 sibling cancel；定位用内部 Channel 加仲裁 Step `ChooseLocation`，按 Step type 取消；fake 用 AbortSignal 可中断地等待。
- 用词不当：`LocateWithProvider` 和 `RecordGeocoderFailure` 用 `gracefulComplete()` 结束分支，按 core/step.md:82-88，这会在事件还在进行时就挂上 Flow 完成请求。本例最后一步也是 `gracefulComplete()`，所以行为不变，但应改为 `deadEnd()`。
- 全部状态放在一个 JSON Attribute `incident-state` 里，调度员能看到位置、provider 和已派车辆，满足要求。
- `AskStation` 没有失败路由。提示说站点从不拒绝，rubric 不评。
- 没有失败项。
- rubric 没覆盖：分支错误地用 GracefulComplete 结束。

10/10
