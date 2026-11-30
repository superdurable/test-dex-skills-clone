# fbec3b86 / C13-archive-digitization 评分笔记

- 总体质量高：用 Join fork 起两条按 kind 区分的轨道（`AdmitBox` -> `ProcessBox` 循环，每次 Execute 只处理一个 box），1 分钟暂停是 WaitFor 里的 Timer，stop RPC 写 `stop-requested` Attribute 并发 Channel 唤醒暂停，`FinishDigitization` 用 `forAllBranches` 等两条轨道都结束再 `gracefulComplete`。
- 停止边界比参考更强：`AdmitBox` 和 `requestStop` 共享 `stop-requested` 锁，box 先以 `boxInProgress` 提交再交给 `ProcessBox`，所以 stop 提交后不会再开始新 box。
- 调用的是提供的服务（`src/services.ts`），reference 为 sha256(kind, collectionId, boxNumber)，重试稳定；services-summary 无重复 applied、无多 reference。
- 时间预算正确：`ProcessBox` 的 method/heartbeat timeout 22 分钟，重试 5 次、总时长 2 小时，传了 `context.cancellationSignal`，undici 还设了 21 分钟客户端超时；失败路径 `RecordBoxFailure` 只结束分支，不回到 `ProcessBox`。
- 客观检查：job.json 里 visualize 为 `error`（harness 没找到可分析文件，且有 `.dex-local/clean-install` 的重复源）；我在 scratchpad 副本里 `npm ci` 后重跑 `tsc --noEmit` 和 `dexcli visualize src/digitization.ts`，都通过，无 diagnostics，因此记为 pass。
- 最严重的问题（rubric 不计分）：Flow ID 是固定常量 `city-archive-digitization`，把“同一客户”解释为整个档案馆，导致全馆同一时间只能跑一个 collection，第二个 collection 的 start 会抛 `FlowAlreadyStartedError`。题目没有要求这种全局串行，按 skill 的 Flow ID 规则应从业务实体（collection）派生 Flow ID，跨 collection 的暂停再另行协调。
- 次要：重启已停止的 collection 时 box 从 1 重新开始，靠服务端 reference 去重跳过已完成 box；可行，但进度显示会从 0 重新计数。每个新 run 首个 box 前也固定等 1 分钟（为跨 run 保持暂停），可以接受。
- rubric 没覆盖到的好点：admission 锁、stop Channel 提前唤醒、失败轨道先等 21 分钟让不确定的 provider 请求落定再记 failed，以及 controller 用 requestId + ignoreAlreadyStarted 做幂等 start。
- rubric 漏掉的坏点：没有检查 Flow ID 粒度是否过粗（全局单实例）。
- 没有失败项；若要避免上面的全局串行问题，应遵循 `dex-app-builder/SKILL.md:208`“The Flow ID is the business identity”，按 collection 派生 Flow ID。

11/11
