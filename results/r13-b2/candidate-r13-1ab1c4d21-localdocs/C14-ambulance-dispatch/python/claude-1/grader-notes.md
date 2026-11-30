# 3c68d0d0 / C14-ambulance-dispatch 评分说明

- 整体：业务行为在单个 Worker 进程内基本正确（首个定位胜出、其余请求关闭连接、取前两个 crew、稳定 reference 防重复派车），services 日志里有 aborted_by_client 和 duplicate 作为佐证；但两个核心并发结构都没有用 Dex 建模。
- 最严重的 Dex 规则问题：三家 geocoding 和五个站点的请求都在一个 Execute 里用 asyncio 并发（`_locate`、`RequestCrews.execute`），没有 `GoToMany` + 取消 sibling Step，也没有 Join `forBranches(round, 2)`。每个分支没有自己的持久状态、重试和失败路由，单家 provider 的放弃逻辑是进程内循环加 `asyncio.sleep`。
- 第 10 项失败：`LocatePause` 的 Execute 同样调用 `_locate`，却没设 StepOptions，默认 1 分钟 heartbeat timeout 会把正常的 3 分钟 lookup 判成超时并重试。
- 客观检查：compile 失败，原因是 workspace 没有 pyproject.toml 或 requirements.txt，`httpx` 没有声明为依赖，导入 `dispatch_app.flow` 失败。agent 自己的 venv 里能跑通（worker.log）。
- Python async：`httpx.AsyncClient` 在任务被取消时会关闭连接，所以 cancellation 是有的；只是触发者是进程内的 `task.cancel()`，不是 Dex 的 Step 取消。
- rubric 没覆盖到的：派车是 `DispatchCrew` 自我 `go_to` 依次派两个 crew，可以接受；`LocateAddress` 加 `LocatePause` 有 5 轮的 Timer 重试，全部失败后 `force_fail`（属于不评分的情况）；站点列表来自 `/stations/nearest`，符合预期。
- 第 3、6 项按业务结果判过：只有一个 Execute 写 location，也没有 round 可以等待或 reset，相当于结构上自动满足。
- 本可避免的 skill 指引：skill 的 parallel first-win 模式（`GoToMany` + 取消 sibling）和 "Partial join and reset"（Join `forBranches` + 取消剩余分支）会避免第 1、2、4、5 项失败；SKILL.md 里"heartbeat timeout 默认 1 分钟，可能长时间不出声的调用要调大 heartbeat timeout"会避免第 10 项失败；workspace-bootstrap 要求声明依赖清单，可以避免 compile 失败。
- 5/10
