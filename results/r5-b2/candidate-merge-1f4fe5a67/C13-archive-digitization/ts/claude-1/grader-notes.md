# 20008876 grader notes (C13, TypeScript)

- 整体质量高：Join fork 两个 self-loop Step（ProcessOcrBox / CorrectColorsOfBox）+ AwaitBothKinds 汇合；box 号在 Step input；box>0 的 WaitFor 是 1 分钟 Timer；Execute 在服务调用前检查 `stop-requested`。
- 时间预算正确：30 分钟 method/heartbeat timeout，显式 retry total duration，SYNC durability；服务失败经 ExecuteFailure.proceedTo 记录为 stopped-early（service-failure），超出 rubric 但合理。
- 测试用 `skipTimer` 跳过暂停而不是把业务时长参数化缩短，做法正确。
- 可见性：每个 kind 一个 TrackProgress Attribute（boxesDone、state），只由本 kind 写；controller 用 getAttributes 读。
- 小瑕疵：stop 期间若正处于 1 分钟暂停，会等暂停结束才停（rubric 明确可接受）。
- 最严重的 Dex 规则问题：无。
- 失败项：无。

rubric_passed/rubric_total: 10/10
